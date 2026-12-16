#!/usr/bin/env python3
"""Validate a WorkBuddy staging directory and optionally build a root-level ZIP."""
import argparse
import hashlib
import io
import json
import os
import re
import sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

try:
    import yaml
except ImportError:
    print(json.dumps({"ok": False, "errors": ["缺少 PyYAML；请在获准使用的 Python 环境安装后重试。"]}, ensure_ascii=False))
    raise SystemExit(2)

REQUIRED = ("name", "display_name", "display_name_en", "description", "description_zh", "description_en", "version", "author")
FORBIDDEN_DIRS = {".git", ".venv", "venv", "node_modules", "__pycache__", ".pytest_cache", ".cache"}
PRIVATE_NAMES = {"config.yaml", "style.yaml", "writing-config.yaml", "history.yaml", "credentials.json", "auth.json"}
TOKEN_PATTERNS = {
    "private_key": re.compile(rb"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----"),
    "github_token": re.compile(rb"\b(?:ghp_|github_pat_)[A-Za-z0-9_]{30,}"),
    "api_key": re.compile(rb"\bsk-[A-Za-z0-9_-]{24,}"),
    "aws_access_key": re.compile(rb"\bAKIA[A-Z0-9]{16}\b"),
}


def _load_local_values() -> dict:
    p = os.environ.get("AI_WORKSPACE_LOCAL_VALUES") or str(Path.home() / ".config" / "ai-workspace" / "local-values.json")
    try:
        data = json.loads(Path(p).read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    except (OSError, json.JSONDecodeError):
        pass
    return {}


def inspect(root, max_bytes, max_source_bytes):
    errors, warnings, files = [], [], []
    if root.is_symlink() or not root.is_dir():
        return {"ok": False, "errors": ["输入必须是实际发布副本目录，不能是软链接。"]}, None
    entries = []
    for current, directories, filenames in os.walk(root, followlinks=False):
        kept = []
        for dirname in sorted(directories):
            entry = Path(current) / dirname
            rel = entry.relative_to(root)
            if entry.is_symlink():
                errors.append(f"软链接不可打包：{rel.as_posix()}")
            elif dirname in FORBIDDEN_DIRS:
                errors.append(f"依赖/缓存/仓库目录不可打包：{rel.as_posix()}（已剪枝）")
            elif len(rel.parts) > 1:
                errors.append(f"目录层级超限：{rel.as_posix()}（已剪枝）")
            else:
                kept.append(dirname)
        directories[:] = kept
        entries.extend(Path(current) / filename for filename in sorted(filenames))
    _raw_extra = (_load_local_values().get("internal_hosts") or {}).get("preflight_internal_domains")
    _extra_hosts = [str(item).strip() for item in _raw_extra if str(item).strip()] if isinstance(_raw_extra, list) else []
    _env_hosts = [item.strip() for item in os.environ.get("SELL_SKILL_INTERNAL_DOMAIN_PATTERNS", "").split(",") if item.strip()]
    _host_pats = [re.escape(item).encode("utf-8") for item in (*_extra_hosts, *_env_hosts)]
    _internal_dep_pat = re.compile(b"|".join([rb"/Users/[^/\s]+/", rb"mcp__cindy_orca__", *_host_pats]))
    source_bytes = 0
    for entry in sorted(entries):
        rel = entry.relative_to(root)
        name = rel.as_posix()
        if entry.is_symlink():
            errors.append(f"软链接不可打包：{name}")
            continue
        if not entry.is_file():
            errors.append(f"非普通文件：{name}")
            continue
        if '\\' in name or ':' in name:
            errors.append(f"路径含跨平台歧义字符：{name}")
            continue
        if entry.name in PRIVATE_NAMES or entry.name.startswith('.env') or entry.suffix.lower() in {'.key', '.pem', '.pyc'} or re.search(r"\.bak(?:[-.]|$)", entry.name):
            errors.append(f"私人配置、凭证或备份文件：{name}；通用配置请先审查并使用明确的示例文件名")
            continue
        file_bytes = entry.stat().st_size
        if source_bytes + file_bytes > max_source_bytes:
            errors.append(f"本地读取预算超限：{name}；预算 {max_source_bytes} 字节（非平台规则，可核对后调 --max-source-bytes）")
            continue
        data = entry.read_bytes()
        source_bytes += len(data)
        for kind, pattern in TOKEN_PATTERNS.items():
            if pattern.search(data):
                errors.append(f"疑似凭证模式 {kind}：{name}（不输出匹配值）")
        if _internal_dep_pat.search(data):
            warnings.append(f"需复核个人路径或内部宿主依赖：{name}")
        files.append((name, data))
    sources = dict(files)
    skill = sources.get('SKILL.md')
    metadata = {}
    if skill is None:
        errors.append('缺少根目录 SKILL.md')
    else:
        try:
            text = skill.decode('utf-8-sig')
            match = re.match(r"\A---[ \t]*\r?\n(.*?)\r?\n---[ \t]*(?:\r?\n|$)", text, re.S)
            if not match:
                raise ValueError('SKILL.md 缺少 YAML frontmatter')
            metadata = yaml.safe_load(match[1])
            if not isinstance(metadata, dict):
                raise ValueError('frontmatter 必须为对象')
            for key in REQUIRED:
                if not isinstance(metadata.get(key), str) or not metadata[key].strip():
                    errors.append(f'必填字段缺失或不是非空字符串：{key}')
            if isinstance(metadata.get('name'), str) and not re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', metadata['name']):
                errors.append('name 应使用小写字母/数字和连字符')
            for key in ('examples_zh', 'examples_en'):
                if key in metadata and (not isinstance(metadata[key], list) or any(not isinstance(x, str) or not x.strip() for x in metadata[key])):
                    errors.append(f'{key} 应为非空字符串条目组成的列表')
        except (UnicodeError, ValueError, yaml.YAMLError) as exc:
            errors.append(f'元数据解析失败：{exc}')
    if not any(n in sources for n in ('LICENSE', 'LICENSE.md', 'LICENSE.txt', 'RIGHTS.md')):
        warnings.append('未见 LICENSE/RIGHTS 文件；发布前需明确版权和再分发依据，不能凭预检通过判断有权销售。')
    report = {'ok': not errors, 'name': metadata.get('name') if isinstance(metadata, dict) else None,
              'files': len(files), 'source_bytes_read': source_bytes, 'max_bytes': max_bytes,
              'errors': errors, 'warnings': warnings,
              'boundary': '只检查列出的静态规则，不证明无秘密、可运行、版权合规或通过平台审核。'}
    if errors:
        return report, None
    data = io.BytesIO()
    with ZipFile(data, 'w', ZIP_DEFLATED, compresslevel=9) as archive:
        for name, contents in files:
            info = ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            archive.writestr(info, contents)
    payload = data.getvalue()
    if len(payload) > max_bytes:
        report['errors'].append(f'ZIP 超限：{len(payload)} > {max_bytes} 字节')
        report['ok'] = False
        report['candidate_zip_bytes'] = len(payload)
        return report, None
    report['zip_bytes'] = len(payload)
    report['sha256'] = hashlib.sha256(payload).hexdigest()
    return report, payload


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('staging', type=Path)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--replace', action='store_true', help='明确允许更新已有的本次候选ZIP')
    parser.add_argument('--max-bytes', type=int, default=3_000_000, help='按当前平台确认的限额调整')
    parser.add_argument('--max-source-bytes', type=int, default=32 * 1024 * 1024, help='本地读取预算，非平台限制')
    args = parser.parse_args()
    if args.max_bytes <= 0 or args.max_source_bytes <= 0:
        parser.error('两个大小上限必须为正整数')
    root = args.staging.absolute()
    if args.output:
        output = args.output.absolute()
        if output.is_symlink() or output.resolve().is_relative_to(root.resolve()):
            parser.error('输出不能是软链接或位于发布副本内，以免重打包包含自身')
        if output.exists() and not args.replace:
            parser.error('输出已存在；核对本次候选后加 --replace，或使用新的文件名')
    try:
        report, payload = inspect(root, args.max_bytes, args.max_source_bytes)
        if report['ok'] and args.output:
            output.parent.mkdir(parents=True, exist_ok=True)
            flags = os.O_WRONLY | os.O_CREAT | (os.O_TRUNC if args.replace else os.O_EXCL)
            flags |= getattr(os, 'O_NOFOLLOW', 0)
            descriptor = os.open(output, flags, 0o644)
            with os.fdopen(descriptor, 'wb') as stream:
                stream.write(payload)
            report['output'] = str(output)
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0 if report['ok'] else 1
    except OSError as exc:
        print(json.dumps({'ok': False, 'errors': [str(exc)]}, ensure_ascii=False))
        return 2


if __name__ == '__main__':
    raise SystemExit(main())

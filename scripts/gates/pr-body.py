#!/usr/bin/env python3
"""PR 正文和任务 issue 逐段对应（task-pr/v1）。

make-pr-body.sh 和 check-pr-body.sh 都调这里：
  make  <owner/repo#号> [--no-closes] [--repo-template <文件>]
        读 issue，打印按 templates/pr-body.md 预填的正文骨架。
  make  <owner/repo#号> --refresh <现有正文文件> [--evidence <证据文件>]
        issue 的 SC 改过之后用：同步前置版本和验收对照，保留人工段落。
        未变项优先取证据文件，再取版本和原文不变的同编号行。变更项用 set 记录本版复测，缺证待核。
        证据文件每行一条：`SC<n> | 状态 | 证据`（也可用制表符分隔）。
  set   <owner/repo#号> <正文文件> SC<n> <状态> <单行证据> [--issue-file <文件>]
        核对整表左列后打印更新的正文，请重定向到新文件。
  check --stage open|ready <正文文件 | owner/repo#PR号> <owner/repo#号>
        open：开 PR 前跑；ready：转 Ready 前跑。不通过退出码 1，逐条打印原因。
  make 和 check 都可加 --issue-file <文件>：issue 正文从本地文件读，不调 gh（离线检查、示例和测试用）。
  「界面证据」段只生成、不检查。
"""
from datetime import datetime
import hashlib
import json
import os
import re
import subprocess
import sys

_LIB_DIR = os.path.join(os.path.dirname(os.path.realpath(__file__)), "lib")
if _LIB_DIR not in sys.path:
    sys.path.insert(0, _LIB_DIR)
_PREV_DONT_WRITE_BYTECODE = sys.dont_write_bytecode
sys.dont_write_bytecode = True
try:
    from gh_app import run_gh
finally:
    sys.dont_write_bytecode = _PREV_DONT_WRITE_BYTECODE

REF_RE = re.compile(r"^([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#([0-9]+)$")
SC_LINE_RE = re.compile(r"^\s*[-*]\s*(?:\[[ xX]\])?\s*(?:\*\*)?(SC([0-9]+)\b.*)$")
ROW_RE = re.compile(r"^\|\s*(?:\*\*)?SC([0-9]+)\b")
SECTIONS = ["改了什么", "范围对照", "验收对照", "定下的决定", "未执行的验证", "风险与回滚"]
STATUSES = {"待验证", "通过", "未通过", "人工手测"}
EXTERNAL_ACCEPTANCE_RE = re.compile(r"在\s*[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[1-9][0-9]*\s*上验收")
STATUS_HINT = "状态：待验证（仅 Draft）/ 通过 / 未通过 / 人工手测；由外部 PR 验收的项写「在 owner/repo#PR号 上验收」，填写完整仓库和实际 PR 号。这表示验收归属，不表示已通过。"
EMPTY_EVIDENCE = {"", "—", "-", "–", "无"}
# ready 档「通过」的证据要能复核：反引号命令、http(s) 链接，或写明在哪个 PR 上验收。
CHECKABLE_EVIDENCE_RE = re.compile(r"`[^`]+`|https?://|在\s*[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+#[1-9][0-9]*\s*上验收")
# 只查证据里的说明文字：反引号命令、链接、双引号里的用例名（如 "TODO"、`todo-lifecycle`）不算空话。
VAGUE_EVIDENCE_RE = re.compile(r"(?<![A-Za-z0-9_-])TODO(?![A-Za-z0-9_-])|功能正常")
# 链接只吃 URL 允许的 ASCII 字符，不吞后面紧跟的中文标点、汉字和 Markdown 链接的右括号。
QUOTED_OR_CODE_RE = re.compile(r"`[^`]*`|https?://[A-Za-z0-9._~:/?#\[\]@!$&'*+,;=%-]+|\"[^\"]*\"|“[^”]*”")
# 验证层只能取 global-rules/testing-standard.md 第二节的 9 个枚举。
LAYERS = {"static", "unit", "contract", "browser-fixture", "cindy-mac", "cindy-windows", "cindy-linux", "paid", "github-live"}
LAYER_RE = re.compile(r"(?<!\w)验证[：:]\s*([^（(，,。;；|]*)")
DECISION_ITEMS = {
    "issue「待定问题」里定的": "<列出已写回 issue 的决定，没有写「无」>",
    "写代码时自己定的": "<列出 issue 没写到的关键取舍，最多 3 条，写明选择、影响和依据。有实际考虑过的备选就写舍弃原因，未试注明。没有写「无」>",
}
UNRUN_HINT = "另写 1 条：检查全绿也覆盖不到、最可能出事的场景。"
ROLLOUT_REPO = "PraiseZhu/ai-workspace"
ROLLOUT_LAST_SEEN_OPEN_AT = "2026-12-04T10:54:10Z"
ROLLOUT_QUERY = """
query {
  repository(owner: "PraiseZhu", name: "ai-workspace") {
    issue(number: 75) {
      closedByPullRequestsReferences(first: 10, includeClosedPrs: true) {
        nodes { mergedAt repository { nameWithOwner } }
      }
    }
  }
}
"""
PLACEHOLDERS = [
    "<无 / 等 #PR号", "<对应 issue", "<文件或模块>", "<改了什么>", "<issue 原文>", "<抄 issue",
    "<无 /", "<有具体依据", "<issue「待定问题」", "<owner/repo>",
    "<列出已写回 issue", "<列出 issue 没写到的",
]


# 合并顺序：Mivo 的 PR 正文必须有一行「合并顺序：」，
# 合并伙伴按它排队自动合本人 PR。写法与 praise-merge src/merge-order.mjs 一致：「无」/「无依赖」，或写出 #号 / owner/repo#号。
ORDER_REPOS = {"xindong/mivo-canvas-plugin", "xindong/cindy-mivo-plugin"}
ORDER_LINE_RE = re.compile(r"^\s*(?:[-*]\s*)?合并顺序\s*[：:]\s*(.*?)\s*$")
ORDER_REF = r"(?:[\w.-]+/[\w.-]+)?#[1-9]\d*"
ORDER_NONE_RE = re.compile(r"(?:无依赖|无|none)(?:[\s，,。.（(].*)?", re.I)
ORDER_WAIT_RE = re.compile(r"#|等待?|先合|先入|合入后|待绑定|依赖于|自检|\b(?:wait|after|pending)\b", re.I)
ORDER_HINT = "合并顺序：<无 / 等 #PR号 合入后>"


def needs_order(repo):
    return repo.lower() in ORDER_REPOS


def select_order_problem(body, expected=None, current=None):
    """正文「合并顺序：」一行的问题；没问题返回 None。"""
    lines = [m for m in (ORDER_LINE_RE.match(line) for line in strip_comments(body).splitlines()) if m]
    if not lines:
        return "缺一行「合并顺序：」（合并伙伴按它排队：没有依赖写「合并顺序：无」，有依赖写「合并顺序：等 #PR号 合入后」）"
    if len(lines) > 1:
        return f"「合并顺序：」有 {len(lines)} 行，只能有一行"
    value = lines[0].group(1)
    if "<" in value:
        return f"「合并顺序：{value}」还是占位，填成「无」或「等 #PR号 合入后」"
    stamp = re.search(r"（自检 ([0-9a-f]{40})）$", value)
    if stamp:
        if current and stamp[1] != current.get("headRefOid"):
            return "自检版本已过期"
        value = value[:stamp.start()].strip()
    if ORDER_NONE_RE.fullmatch(value):
        if ORDER_WAIT_RE.search(value):
            return "无依赖不能同时写等待"
        if expected:
            return "合并顺序须与上游实际 PR 一致，不能填无依赖"
        return None
    if re.match(r"无|none", value, re.I) or expected == []:
        return "无依赖不能同时写等待"
    if value == "待绑定":
        if not expected or expected[0] != "合并顺序：待绑定":
            return "缺少有效的待绑定记录"
    elif not re.fullmatch(rf"(?:等\s*)?{ORDER_REF}(?:、{ORDER_REF})*(?:\s*合入后)?", value):
        return "合并顺序格式错误"
    if expected and "合并顺序：" + value != expected[0]:
        return "合并顺序须与上游实际 PR 一致"
    return None


def order_inputs(issue, ref):
    module = os.path.join(_LIB_DIR, "../../../skills/approve-exec/scripts/lib/issue.mjs")
    script = """
        import {readFileSync} from 'node:fs';
        import {pathToFileURL} from 'node:url';
        const {orderInputs} = await import(pathToFileURL(process.argv[1]));
        try { console.log(JSON.stringify(orderInputs(readFileSync(0,'utf8'),process.argv[2]))); }
        catch (e) { console.error(e.message); process.exitCode=1; }
    """
    try:
        result = subprocess.run(["node", "--input-type=module", "-e", script, module, ref],
                                input=issue, text=True, capture_output=True, check=True)
        return json.loads(result.stdout)
    except subprocess.CalledProcessError as error:
        fail("依赖解析失败：" + error.stderr[:240])
    except (OSError, ValueError):
        fail("无法读取任务依赖")


def task_refs(body):
    return [s.lower() for s in re.findall(r"^\s*任务 issue[：:]\s*([\w.-]+/[\w.-]+#\d+)\s*$",
                                          strip_comments(body), re.M)]


def task_pull(ref, fields, inputs):
    if not inputs.get("pr_repo"):
        return gh_view("pr", ref, fields)
    pull = gh_view("pr", ref, fields + ",headRepository,headRepositoryOwner,author")
    if pull.get("state") == "CLOSED":
        return pull
    owner = (pull.get("headRepositoryOwner") or {}).get("login")
    name = (pull.get("headRepository") or {}).get("name")
    author = (pull.get("author") or {}).get("login", "").lower()
    expected = inputs.get("source_repo") or inputs["pr_repo"]
    trusted = {os.environ.get("APPROVE_EXEC_OWNER", "PraiseZhu").lower(), "praisebuild[bot]", "app/praisebuild"}
    if not owner or not name or f"{owner}/{name}".lower() != expected.lower() or author not in trusted:
        fail(f"{ref} 来源仓或作者不符")
    return pull


def resolve_upstream(ref):
    repo, num = parse_ref(ref, "上游")
    issue = gh_view("issue", ref, "body,state,stateReason")
    if issue.get("stateReason") == "NOT_PLANNED":
        fail(f"上游 {ref} 已撤回")
    inputs = order_inputs(issue["body"], ref)
    base = inputs["base"]
    target = inputs.get("pr_repo", repo)
    try:
        raw = run_gh(["api", f"repos/{repo}/issues/{num}/timeline?per_page=100",
                      "--paginate", "--slurp"], check=True).stdout
        events = [event for page in json.loads(raw) for event in page]
    except (OSError, ValueError, TypeError, subprocess.SubprocessError):
        fail(f"读不到 {ref} 的 PR 关联")
    # 时间线可能多次引用同一 PR。只认目标仓、当前正文明确归属该任务的有效 PR。
    numbers = set()
    for event in events:
        source = (event.get("source") or {}).get("issue") or {}
        if not source.get("pull_request") or source.get("repository_url", "").lower() != "https://api.github.com/repos/"+target.lower():
            continue
        if task_refs(source.get("body") or "") == [ref.lower()]:
            numbers.add(source["number"])
    active = []
    for number in numbers:
        pr = f"{target}#{number}"
        info = task_pull(pr, "number,state,body,baseRefName,headRefOid,mergeCommit,mergedAt", inputs)
        if info["state"] == "CLOSED":
            continue
        if info["number"] != number or task_refs(info["body"]) != [ref.lower()] or info["baseRefName"] != base:
            fail(f"{pr} 编号、归属或目标分支不符")
        merged = info["state"] == "MERGED"
        version = (info.get("mergeCommit") or {}).get("oid") if merged else info["headRefOid"]
        if info["state"] not in ("OPEN", "MERGED") or not re.fullmatch("[0-9a-f]{40}", version or ""):
            fail(f"{pr} 缺少有效版本")
        merged_at = github_timestamp(info.get("mergedAt")) if merged else None
        record = (pr, base, "合入" if merged else "预跑", version)
        active.append((merged_at, number, record))
    if len(active) > 1 and any(at is None for at, _, _ in active):
        fail(f"{ref} 存在多个有效 PR，请先核对替换关系")
    if not active and numbers:
        fail(f"{ref} 的 PR 已关闭或撤回")
    # GitHub 的合入时间精确到秒，同秒时以 PR 编号稳定排序。
    return max(active)[2] if active else None


def order_block(ref, issue, offline, stage="open", inputs=None):
    repo, _ = parse_ref(ref, "任务")
    upstream = (inputs or order_inputs(issue, ref))["upstream"]
    if not upstream:
        return []
    records, waiting = [], []
    for dep in upstream:
        match = None if offline else resolve_upstream(dep)
        if not match:
            if stage == "ready" or needs_order(repo):
                fail(f"{dep} 尚未绑定有效 PR，不能写无依赖")
            records.append(f"上游版本：{dep} 待绑定")
            continue
        pr, base, phase, sha = match
        if stage == "ready" and phase != "合入":
            fail(f"{pr} 尚未合入，预跑不能作为最终证据")
        waiting.append(pr[len(repo):] if pr.lower().startswith(repo.lower()+"#") else pr)
        records.append(f"上游版本：{dep} → {pr} → {base} {phase} {sha}")
    order = "等 " + "、".join(waiting) + " 合入后" if waiting else "待绑定"
    return ["合并顺序：" + order, *records]


def check_order(body, issue, ref, offline, stage, current):
    repo, _ = parse_ref(ref, "任务")
    inputs = order_inputs(issue, ref)
    if inputs.get("video"):
        problem = select_order_problem(body) if needs_order(repo) else None
        if problem:
            fail(problem)
        return
    expected = order_block(ref, issue, offline, stage, inputs)
    lines = strip_comments(body).splitlines()
    actual = [line.strip() for line in lines if re.match(r"^\s*上游版本[：:]", line)]
    orders = [m.group(1) for m in map(ORDER_LINE_RE.match, lines) if m]
    if actual != expected[1:]:
        fail("上游版本不符，请刷新并重新验证")
    if orders or expected or needs_order(repo):
        problem = select_order_problem(body, expected, current)
        if problem:
            fail(problem)
    if stage == "open" and current and not current.get("isDraft") and any(" 合入 " not in s for s in actual):
        fail("前置未就绪时只能开 Draft")
    if stage == "ready" and current and (expected or "## 分工与交接" in issue):
        stamps = [s for s in lines if s.startswith("验收版本：")]
        if stamps != [acceptance_version(issue, current)]:
            fail("验收版本缺失或已变，请用 --refresh 和 --pr 更新后复测")


def acceptance_version(issue, current):
    sha = current.get("headRefOid") or ""
    if not re.fullmatch("[0-9a-f]{40}", sha):
        fail("读不到当前 PR 提交")
    criteria = json.dumps(select_issue_scs(issue), ensure_ascii=False)
    version = hashlib.sha256(criteria.encode()).hexdigest()[:16]
    return f"验收版本：{current['baseRefName']} {sha} 验收标准 {version}"


def fail(msg):
    print(f"❌ {msg}", file=sys.stderr)
    sys.exit(1)


def parse_ref(ref, what):
    m = REF_RE.match(ref or "")
    if not m:
        fail(f"{what}格式必须是 owner/repo#号（当前：'{ref}'）")
    return m.group(1), m.group(2)


def gh_view(kind, ref, fields):
    repo, num = parse_ref(ref, "issue " if kind == "issue" else "PR ")
    try:
        out = run_gh([kind, "view", num, "-R", repo, "--json", fields], check=True).stdout
        return json.loads(out)
    except (subprocess.SubprocessError, OSError, ValueError):
        fail(f"读不到 {kind} {ref}（不存在、无权限或 gh 不可用）")


def issue_body_of(ref, issue_file, source=None):
    """issue 正文：给了 --issue-file 就读本地文件，否则用 gh 读。"""
    parse_ref(ref, "issue ")
    if not issue_file:
        record = gh_view("issue", ref, "body,createdAt" if source is not None else "body")
        if source is not None:
            source.append(f"验收来源：{ref} 编辑历史，从 {record.get('createdAt') or '首版待核'} 回读首个有效版本及禁项。")
        return record.get("body") or ""
    try:
        with open(issue_file, encoding="utf-8") as f:
            return f.read()
    except OSError:
        fail(f"读不到 issue 文件 {issue_file}")


def pop_issue_file(args):
    """从参数里取出 --issue-file <文件>，返回 (剩下的参数, 文件或 None)。"""
    rest, issue_file = [], None
    it = iter(args)
    for a in it:
        if a == "--issue-file":
            issue_file = next(it, None)
            if not issue_file:
                fail("--issue-file 后面要跟文件路径")
        else:
            rest.append(a)
    return rest, issue_file


def strip_comments(text):
    return re.sub(r"<!--.*?-->", "", text, flags=re.S)


def sections(body, level="## "):
    """按标题切段：{标题: 正文}。只认行首的指定级别标题。"""
    out, cur = {}, None
    for line in body.splitlines():
        if line.startswith(level) and not line.startswith(level + "#"):
            cur = line[len(level):].strip()
            out.setdefault(cur, [])
        elif cur is not None:
            out[cur].append(line)
    return {k: "\n".join(v) for k, v in out.items()}


def section_by_prefix(secs, prefix):
    for k, v in secs.items():
        if k.startswith(prefix):
            return v
    return None


def select_issue_scs(issue_body):
    """issue 验收标准里的 SC 行：[(编号, 原文)]。"""
    secs = sections(strip_comments(issue_body))
    text = section_by_prefix(secs, "验收标准") or section_by_prefix(secs, "整体验收") or ""
    scs = []
    for line in text.splitlines():
        m = SC_LINE_RE.match(line)
        if m:
            scs.append((int(m.group(2)), m.group(1).replace("**", "").strip()))
    return scs


def to_cell(text):
    return text.replace("|", "\\|").strip()


def to_bullets(text, fallback):
    lines = [line.strip() for line in strip_comments(text or "").splitlines() if line.strip()]
    lines = [line[2:].strip() if line[:2] in ("- ", "* ") else line for line in lines]
    return "；".join(line.rstrip("。；;") for line in lines) + "。" if lines else fallback


# refresh 按 SC 编号重排验收表，避免改动句子后丢失对应关系。

SC_TOKEN_RE = re.compile(r"^\s*[-*]\s*(?:\[[ xX]\])?\s*(?:\*\*)?(SC([0-9]+[a-z]?)(?![\w]).*)$")
ROW_TOKEN_RE = re.compile(r"^\|\s*(?:\*\*)?SC([0-9]+[a-z]?)(?![\w])")
TABLE_HEAD_RE = re.compile(r"^\|\s*验收项\s*\|\s*状态\s*\|\s*证据\s*\|\s*$")


def select_issue_sc_tokens(issue_body):
    """issue 验收标准里的 SC 行：[(编号, 原文)]，编号含 SC2a 这类字母后缀。"""
    secs = sections(strip_comments(issue_body))
    text = section_by_prefix(secs, "验收标准") or section_by_prefix(secs, "整体验收") or ""
    return [(m.group(2), m.group(1).replace("**", "").strip()) for m in map(SC_TOKEN_RE.match, text.splitlines()) if m]


def to_row_cells(line):
    cells = [c.strip() for c in re.split(r"(?<!\\)\|", line.strip())]
    return cells[1:-1] if len(cells) >= 2 and cells[0] == "" and cells[-1] == "" else cells


def select_evidence(lines):
    """{编号: (状态, 证据)}，来自现有表格行或证据文件行。"""
    out = {}
    for line in lines:
        line = line.strip()
        if not line:
            continue
        if "\t" in line and not line.startswith("|"):
            cells = [c.strip() for c in line.split("\t")]
        else:
            cells = to_row_cells(line if line.startswith("|") else f"| {line} |")
        m = re.match(r"^(?:\*\*)?SC([0-9]+[a-z]?)(?![\w])", cells[0]) if cells else None
        if not m or len(cells) < 3:
            continue
        out[m.group(1)] = (cells[-2], cells[-1])
    return out


# 只识别生成器实际写入的行，保留同名段下的人工补充和仓库模板。
HANDOFF_ROWS = {
    "只读参考": re.compile(r"无|- `[^`]+`"),
    "四个时点": re.compile(r"(?:开草稿|开发|最终验收|合入)：.*"),
    "分工与交接": re.compile(r"(?:分工|上游输入输出|下游接收|验收映射|风险|回滚)：.*"),
}


def handoff_sections(secs):
    for name, pattern in HANDOFF_ROWS.items():
        value = (section_by_prefix(secs, name) or "").strip()
        if value:
            yield "### " + name, pattern, value.splitlines()


def handoff_span(lines, title, pattern, rows):
    start = lines.index(title) + 1
    while start < len(lines) and not lines[start].strip():
        start += 1
    end = start
    # 任务原文可能有续行。完整匹配后仍要检查其后有无旧的生成行。
    if lines[start:start + len(rows)] == rows:
        end += len(rows)
    while end < len(lines) and pattern.fullmatch(lines[end]):
        end += 1
    return start, end


def refresh_handoff(lines, secs):
    changed = False
    insert = 2 if len(lines) > 1 and lines[1].startswith("Closes ") else 1
    for title, pattern, rows in handoff_sections(secs):
        if title not in lines:
            lines[insert:insert] = ["", title, "", *rows]
            insert += 3 + len(rows)
            changed = True
            continue
        start, end = handoff_span(lines, title, pattern, rows)
        if lines[start:end] != rows:
            lines[start:end] = rows
            changed = True
    return changed


# Read complete historical bodies in the same request as the current issue.
# GitHub returns newest first. Never promote a PR snapshot to an issue revision.
HISTORY_QUERY = """
query($owner:String!, $repo:String!, $number:Int!) {
  repository(owner:$owner, name:$repo) {
    issue(number:$number) {
      body createdAt lastEditedAt
      userContentEdits(last:50) { totalCount nodes { editedAt deletedAt diff } }
    }
  }
}
"""


def revision_history(ref, pr_ref=None, current=None):
    repo, num = parse_ref(ref, "issue ")
    owner, name = repo.split("/")
    try:
        query = HISTORY_QUERY
        if pr_ref:
            pr_repo, number = parse_ref(pr_ref, "PR ")
            if pr_repo.lower() != repo.lower():
                fail("当前 PR 的目标仓或目标分支不符")
            # Both reads share the existing PR request. Validate the issue snapshot below.
            fields = "pullRequest(number:" + str(int(number)) + ") { body baseRefName headRefOid isDraft createdAt }"
            query = query.replace("issue(number:", fields + "\n    issue(number:")
        args = ["api", "graphql", "-f", "query=" + query,
                "-f", "owner=" + owner, "-f", "repo=" + name, "-F", "number=" + num]
        data = json.loads(run_gh(args, check=True).stdout)
        repository = data["data"]["repository"]
        if pr_ref:
            current.update(repository["pullRequest"])
        issue = repository["issue"]
        body = issue["body"]
        created = issue["createdAt"]
        edits = issue.get("userContentEdits") or {}
        nodes = list(reversed(edits.get("nodes") or []))
        if not created or data.get("errors") or len(nodes) != edits.get("totalCount"):
            return body, []
        if not nodes:
            return body, [] if issue["lastEditedAt"] else [(created, body)]
        if any(not n or n.get("deletedAt") or not n.get("diff") or not n.get("editedAt") for n in nodes):
            return body, []
        if (nodes[0]["editedAt"] != created or nodes[-1]["editedAt"] != issue["lastEditedAt"]
                or nodes[-1]["diff"] != body):
            return body, []
        return body, [(n["editedAt"], n["diff"]) for n in nodes]
    except (subprocess.SubprocessError, OSError, ValueError, KeyError, TypeError):
        fail(f"读不到 issue {ref} 的正文与编辑历史")


def normalized(text):
    return " ".join(text.replace("**", "").split())


# Per-row version metadata is only for reusing explicitly recorded test results.
# Authorization still comes from the original decision, never the PR.
RETEST = re.compile(r" <!-- retest:[a-f0-9]{64} -->$")


def retest_mark(ref, n, version, status, evidence):
    if not version:
        return ""
    data = json.dumps([ref.lower(), n, version, status, evidence], ensure_ascii=False)
    return " <!-- retest:" + hashlib.sha256(data.encode()).hexdigest() + " -->"


def basis_changes(ref, history, scs):
    affected, notes = {}, []
    previous = None
    for version, body in history:
        entries = select_issue_sc_tokens(body)
        criteria = {n: normalized(text) for n, text in entries}
        if len(entries) != len(criteria):
            history = []
            break
        if not previous and not criteria:
            continue  # pending issue before the first actual task
        secs = sections(strip_comments(body))
        limits = {key: normalized(section_by_prefix(secs, key) or "")
                  for key in ("不做", "绝不能发生的事")}
        if previous:
            old_version, old, bans = previous
            for n in dict.fromkeys([*old, *criteria]):
                if old.get(n) == criteria.get(n):
                    continue
                kind = "删除" if n not in criteria else "新增" if n not in old else "改写"
                notes.append(f"SC{n} {kind} {old_version} → {version}")
                affected[n] = (version, criteria.get(n), limits)
                # Historical text stays in the local, authorized comparison.
                print(f"{ref} {old.get(n, '无')} → {criteria.get(n, '无')}", file=sys.stderr)
            for key in limits:
                if bans[key] != limits[key]:
                    ids = dict.fromkeys([*old, *criteria])
                    notes.append(f"{key} {old_version} → {version} 影响 " + "、".join("SC"+n for n in ids))
                    for n in ids:
                        affected[n] = (version, criteria.get(n), limits)
                    print(f"{key} {bans[key]} → {limits[key]}", file=sys.stderr)
        previous = version, criteria, limits
    if not history or not previous:
        return dict.fromkeys(n for n, _ in scs), [f"验收依据：{ref} 首版待核，按原职责回读来源，不能沿用旧授权或通过。"]
    if notes:
        return affected, [f"验收变更：{ref} 编辑历史，核对修订授权及复测证据。" + "；".join(notes)]
    return affected, []


def refresh(ref, body_path, evidence_path, issue_file=None, pr_ref=None):
    with open(body_path, encoding="utf-8") as f:
        lines = f.read().splitlines()
    start = next((i for i, line in enumerate(lines) if TABLE_HEAD_RE.match(line)), None)
    if start is None:
        fail(f"{body_path} 里找不到「| 验收项 | 状态 | 证据 |」表头")
    end = start + 1
    while end < len(lines) and lines[end].lstrip().startswith("|"):
        end += 1
    old = select_evidence(line for line in lines[start + 2:end] if ROW_TOKEN_RE.match(line))
    given = {}
    if evidence_path:
        with open(evidence_path, encoding="utf-8") as f:
            given = select_evidence(f.read().splitlines())
    issue, history = (issue_body_of(ref, issue_file), []) if issue_file else revision_history(ref)
    scs = select_issue_sc_tokens(issue)
    affected, notes = basis_changes(ref, history, scs)
    previous = {normalized(cells[0]) for cells in map(to_row_cells, lines[start+2:end]) if cells}
    inputs = order_inputs(issue, ref)
    block = order_block(ref, issue, issue_file, inputs=inputs)
    before = [line for line in lines[:start] if not line.startswith(("验收变更：", "验收依据："))]
    pos = 2 if len(before) > 1 and before[1].startswith("Closes ") else 1
    before[pos:pos] = notes
    after = lines[end:]
    versions = [line.strip() for line in lines if line.strip().startswith("上游版本：")]
    changed = versions != block[1:]
    required = needs_order(ref.split("#")[0])
    reset_order = False
    if not inputs.get("video"):
        changed |= refresh_handoff(before, sections(strip_comments(issue)))
        if not block and (required or any(map(ORDER_LINE_RE.match, lines))):
            reset_order = select_order_problem("\n".join(lines), []) is not None
            changed |= reset_order
    if pr_ref:
        repo, number = parse_ref(pr_ref, "当前 PR")
        if issue_file or repo.lower() != inputs.get("pr_repo", ref.split("#")[0]).lower():
            fail("--pr 须在线核对同仓 PR")
        current = task_pull(pr_ref, "number,body,baseRefName,headRefOid,state", inputs)
        if (current.get("state") != "OPEN" or current.get("number") != int(number)
                or task_refs(current["body"]) != [ref.lower()]
                or current.get("baseRefName") != order_inputs(issue, ref)["base"]):
            fail("当前 PR 状态、编号、归属或目标分支不符")
        stamp = acceptance_version(issue, current)
        # A criteria-only revision invalidates individual rows, not the tested commit.
        stamps = [line for line in lines if line.startswith("验收版本：")]
        changed |= (len(stamps) != 1 or stamps[0].split(" 验收标准 ")[0] != stamp.split(" 验收标准 ")[0])
        before = [line for line in before if not line.startswith("验收版本：")]
        after = [line for line in after if not line.startswith("验收版本：")]
        before.insert(2 if len(before) > 1 and before[1].startswith("Closes ") else 1, stamp)
    if block or versions or reset_order:
        def manual(line):
            return not ORDER_LINE_RE.match(line) and not line.strip().startswith("上游版本：")
        before = list(filter(manual, before))
        after = list(filter(manual, after))
        pos = 2 if len(before) > 1 and before[1].startswith("Closes ") else 1
        before[pos:pos] = block or (["合并顺序：无"] if required else [])
    if not scs:
        fail(f"issue {ref} 的验收标准没有 SC<n> 编号项，先补齐 issue")
    ids = [n for n, _ in scs]
    for n in [n for n in given if n not in ids]:
        print(f"⚠️  证据文件里的 SC{n} 不在 issue 里，没用上", file=sys.stderr)
    for n in [n for n in old if n not in ids]:
        print(f"⚠️  正文原有的 SC{n} 已不在 issue 里，已删掉这一行", file=sys.stderr)
    rows = []
    for n, text in scs:
        prior = old.get(n)
        supplied = given.get(n)
        invalid = changed or normalized(to_cell(text)) not in previous
        if n in affected:
            # Import files carry no revision. Never let one restore a stale pass.
            if supplied:
                print(f"SC{n} 变更后请用 set 记录本版复测结果", file=sys.stderr)
                supplied = None
            if prior:
                plain = RETEST.sub("", prior[1])
                mark = retest_mark(ref, n, affected[n], prior[0], plain)
                invalid |= not mark or prior[1] != plain + mark
        if prior and invalid:
            old_text = RETEST.sub("", prior[1]).removeprefix("原记录（须复测）：")
            prior = ("待验证", "—" if old_text in EMPTY_EVIDENCE else "原记录（须复测）：" + old_text)
        status, evidence = supplied or prior or ("待验证", "—")
        if n not in given and n not in old:
            print(f"⚠️  SC{n} 是新出现的，先填了「待验证」", file=sys.stderr)
        rows.append(f"| {to_cell(text)} | {status} | {evidence} |")
    print("\n".join(before + lines[start:start + 2] + rows + after))


def set_evidence(args):
    if len(args) not in (5, 7) or (len(args) == 7 and args[5] != "--issue-file"):
        fail("用法：pr-body.py set <owner/repo#号> <正文文件> SC<n> <状态> <证据> [--issue-file <文件>]")
    ref, path, sc, status, evidence = args[:5]
    _, issue_file = pop_issue_file(args[5:])
    if status not in STATUSES and not EXTERNAL_ACCEPTANCE_RE.fullmatch(status):
        fail(f"状态无效。下一步：按表头注释填写。{STATUS_HINT}")
    if not evidence.strip() or any(value.splitlines() != [value] for value in (status, evidence)):
        fail("证据不能为空，状态与证据不能跨行。下一步：使用单行文字，换行改用 <br>。")

    issue, history = (issue_body_of(ref, issue_file), []) if issue_file else revision_history(ref)
    originals = select_issue_sc_tokens(issue)
    affected, _ = basis_changes(ref, history, originals)
    expected = {f"SC{n}": to_cell(text) for n, text in originals}
    if not originals or len(expected) != len(originals) or sc not in expected:
        fail(f"issue 验收项缺失、重复或没有指定编号。下一步：核对 {ref} 中的 SC 编号。")
    try:
        with open(path, encoding="utf-8", newline="") as f:
            lines = f.readlines()
    except (OSError, UnicodeError):
        fail("无法读取 PR 正文。下一步：检查文件路径和 UTF-8 编码。")
    hint = f"下一步：用 python3 scripts/gates/pr-body.py make {ref} --refresh <正文文件> 重建表格，再核对证据。"
    visible = strip_comments("".join(lines))
    if f"任务 issue：{ref}" not in visible.splitlines():
        fail(f"正文没有对应的任务 issue。下一步：确认正文属于 {ref}。")
    headers = [i for i, line in enumerate(lines) if TABLE_HEAD_RE.match(line)]
    if len(headers) != 1:
        fail(f"需要唯一的验收对照表。{hint}")
    start = headers[0] + 2
    if start >= len(lines) or not re.fullmatch(r"\|(?:\s*:?-+:?\s*\|){3}", lines[start - 1].strip()):
        fail(f"表头下方需要三列分隔行。{hint}")
    h2 = sections(visible)
    section = (h2 if "改了什么" in h2 else sections(visible, "### ")).get("验收对照", "")
    visible_rows = [line for line in section.splitlines() if ROW_TOKEN_RE.match(line.strip())]
    rows = {}
    for i in range(start, len(lines)):
        if not lines[i].lstrip().startswith("|"):
            break
        cells = to_row_cells(lines[i])
        match = ROW_TOKEN_RE.match(lines[i])
        if not match or len(cells) != 3:
            fail(f"第 {i + 1} 行不是三列验收项。{hint}")
        key = "SC" + match.group(1)
        if key in rows or cells[0] != expected.get(key):
            fail(f"{key} 重复或左列与 issue 原文不一致（含验证层）。{hint}")
        rows[key] = i
    if rows.keys() != expected.keys() or visible_rows != [strip_comments(lines[i]).rstrip("\r\n") for i in rows.values()]:
        fail(f"验收项不全。{hint}")
    i = rows[sc]
    ending = lines[i].removeprefix(lines[i].rstrip("\r\n"))
    value = to_cell(evidence)
    mark = retest_mark(ref, sc[2:], affected.get(sc[2:]), status, value)
    lines[i] = f"| {expected[sc]} | {status} | {value}{mark} |{ending}"
    sys.stdout.write("".join(lines))


# make

UI_TIERS = ("不涉及", "样式", "交互")


def to_ui_block(issue_secs, repo):
    """「界面证据」段骨架：issue「界面与交互预期」首行写了档位就照抄档位，否则给三选一占位。"""
    first = next((line.strip() for line in strip_comments(section_by_prefix(issue_secs, "界面与交互预期") or "").splitlines() if line.strip()), "")
    tier = next((t for t in UI_TIERS if first.startswith(t)), None)
    if tier == "不涉及":
        return [first]
    head = tier or "<第一行写档位，三选一：「不涉及：<原因>」/「样式」/「交互」，和 issue「界面与交互预期」一致。不涉及就删掉下面几行。>"
    # 与 templates/pr-body.md 的三问保持一致，供作者自行判断界面档位。
    lines = [head, "",
             "1. 有没有部件多了、少了，或换了一种样子（选中、禁用、隐藏、出错、加载中、空白等）？<是 / 否>",
             "2. 有没有从一个界面进到另一个界面再回来（面板、弹窗、子页、返回）？<是 / 否>",
             "3. 用户要连续操作几步才能看到改动结果？<是 / 否>", "",
             "<任一「是」就是交互档；都「否」是样式档；拿不准按交互档。>", "",
             "| 改前 | 改后 |", "|---|---|", "| <截图> | <截图> |", "",
             "截图说明：<按哪条设计规范改的；在什么环境截的；哪些真实场景没覆盖。>"]
    if tier != "样式":
        lines += ["", f"Demo（只有「交互」档贴）：https://<demo-site-host>/#/{repo}/pr-<号>", "",
                  "- 形态：<issue 形态清单的每一项各对应 demo 哪一页>",
                  "- 流程：<issue 流程清单的每一条，从哪个真实入口点进去，走到哪个结束态>"]
    return lines


def make(args):
    args, issue_file = pop_issue_file(args)
    if not args:
        fail("用法：make-pr-body.sh <owner/repo#号> [--no-closes] [--repo-template <文件>] [--issue-file <issue 正文文件>]")
    ref, closes, repo_tpl, body_path, evidence_path = args[0], True, None, None, None
    pr_ref = None
    rest = args[1:]
    while rest:
        a = rest.pop(0)
        if a == "--no-closes":
            closes = False
        elif a == "--repo-template" and rest:
            repo_tpl = rest.pop(0)
        elif a == "--pr" and rest:
            pr_ref = rest.pop(0)
        elif a == "--refresh" and rest:
            body_path = rest.pop(0)
        elif a == "--evidence" and rest:
            evidence_path = rest.pop(0)
        else:
            fail(f"不认识的参数：{a}")
    if pr_ref and not body_path:
        fail("--pr 只能和 --refresh 一起用")
    if evidence_path and not body_path:
        fail("--evidence 只能和 --refresh 一起用")
    if body_path:
        return refresh(ref, body_path, evidence_path, issue_file, pr_ref)
    source = []
    issue_body = issue_body_of(ref, issue_file, source)
    scs = select_issue_scs(issue_body)
    if not scs:
        fail(f"issue {ref} 的验收标准没有 SC<n> 编号项，先补齐 issue")
    secs = sections(strip_comments(issue_body))
    head = [f"任务 issue：{ref}"] + ([f"Closes {ref}"] if closes else [])
    head.extend(source)
    block = order_block(ref, issue_body, issue_file)
    head.extend(block)
    if not block and needs_order(ref.split("#")[0]):
        head.append(ORDER_HINT)
        print("⚠️  填好「合并顺序：」：没有依赖写「无」；要等别的 PR 先合就写「等 #PR号 合入后」（写 PR 号，不是 issue 号）。合并伙伴按它排队自动合。", file=sys.stderr)
    table = ["| 验收项 | 状态 | 证据 |", "|---|---|---|"] + [f"| {to_cell(t)} | 待验证 | — |" for _, t in scs]

    for title, _, rows in handoff_sections(secs):
        head.extend(["", title, "", *rows])

    if block or "分工与交接" in secs:
        head.extend(["", "### 预跑记录", "", "无。最终复测结果填入验收对照。"])
    if repo_tpl:
        with open(repo_tpl, encoding="utf-8") as f:
            tpl = f.read()
        block = "\n".join(["### 验收对照", "", f"<!-- {STATUS_HINT} -->", *table, ""])
        print("\n".join(head) + "\n\n" + tpl.rstrip() + "\n\n" + block)
        print("⚠️  目标仓模板：把上面「### 验收对照」挪到验证那一节下面；「明确不包含」抄 issue「不做」。", file=sys.stderr)
        return

    # issue「目标」新写法先写问题、再写做完后能做到什么：PR 的一句话结论取最后一段。
    goal_paras = [x for x in re.split(r"\n\s*\n", strip_comments(section_by_prefix(secs, "目标") or "")) if x.strip()]
    goal = to_bullets(goal_paras[-1] if goal_paras else "", "<对应 issue「目标」，一句话结论：合入后用户能做到什么，或修好了什么。>")
    not_do = to_bullets(section_by_prefix(secs, "不做"), "无")
    dep = to_bullets(section_by_prefix(secs, "依赖"), "无")
    print("\n".join([
        *head, "",
        "## 改了什么", "", f"{goal}", "",
        "- **<变化主题>**：<用户能看到的变化，一句话。>", "",
        "## 界面证据", "", *to_ui_block(secs, ref.split("#")[0]), "",
        "## 验收对照", "", f"<!-- {STATUS_HINT} -->", *table, "",
        "**自动验证**：`<命令>` → <结果>。新测试防的是：<撤掉哪处改动它会失败>。",
        "**人工实操**：无", "",
        "## 未执行的验证", "", f"<无 / 哪条 SC 或哪类验证没做、为什么、谁来验、什么时候验。{UNRUN_HINT}>", "",
        "## 风险与回滚", "",
        "- 涉及：无",
        "- 回滚：<revert 本 PR 即可 / 还要做什么>",
        "- 已知缺口：无", "",
        "## 范围对照", "",
        "- 本 PR 改了：`<文件或模块>`：<改了什么>（都在 issue「范围」内）",
        "- 超出 issue 范围：无",
        f"- 明确不包含：{not_do}",
        f"- 依赖：{dep}",
        "- 老版本兼容：<不影响 / 影响什么、怎么兼容>", "",
        "## 定下的决定", "", *[f"- {label}：{hint}" for label, hint in DECISION_ITEMS.items()],
    ]))


# check

def github_timestamp(value):
    if not isinstance(value, str):
        return None
    try:
        timestamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return timestamp if timestamp.tzinfo else None
    except ValueError:
        return None


def rollout_merged_at():
    try:
        result = run_gh(["api", "graphql", "-f", f"query={ROLLOUT_QUERY}"], check=True)
        nodes = json.loads(result.stdout)["data"]["repository"]["issue"]["closedByPullRequestsReferences"]["nodes"]
        merged = [github_timestamp(node["mergedAt"]) for node in nodes
                  if node["mergedAt"] and node["repository"]["nameWithOwner"] == ROLLOUT_REPO]
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
        return None
    return merged[0] if len(merged) == 1 else None


def has_decision_content(section, item):
    if item.group("value").strip():
        return True
    for line in section[item.end():].splitlines():
        if not line.strip():
            continue
        return len(line) - len(line.lstrip()) >= item.start("label") - item.start()
    return False


def decision_problems(section, stage, created_at):
    section = section.expandtabs(4)
    problems = []
    for label in DECISION_ITEMS:
        matches = list(re.finditer(rf"^ *[-*] +(?P<label>{re.escape(label)})[：:](?P<value>.*)$", section, flags=re.M))
        if not matches:
            problems.append(f"「定下的决定」缺少「{label}」小项")
        elif stage == "ready" and not any(has_decision_content(section, item) for item in matches):
            problems.append(f"「定下的决定」的「{label}」内容未填写。没有内容时写「无」")
    if not problems or not created_at:
        return problems
    merged_at = rollout_merged_at()
    if merged_at is None:
        print(f"⚠️  无法确认 {ROLLOUT_REPO}#75 的合入时间，兜底按已确认未合入的时间 {ROLLOUT_LAST_SEEN_OPEN_AT} 判断", file=sys.stderr)
    legacy_cutoff = merged_at or github_timestamp(ROLLOUT_LAST_SEEN_OPEN_AT)
    if created_at < legacy_cutoff:
        for problem in problems:
            print(f"⚠️  PR 创建于兼容分界 {legacy_cutoff.isoformat()} 之前。{problem}", file=sys.stderr)
        return []
    return problems


def layer_fields(sc_text):
    # 只识别独立字段。跳过示例中的字段名，保留“验证：`unit`”的值。
    quoted = r'`[^`]*`|「[^」]*」|“[^”]*”|"[^"]*"'
    text = re.sub(quoted, lambda m: m.group().replace("验证", "示例"), sc_text)
    return LAYER_RE.findall(text)


def verification_layers(sc_text):
    found = layer_fields(sc_text)
    if not found:
        return None
    return [x for x in re.split(r"[\s、/+&和]+", found[-1].replace("`", "")) if x]


def check_issue_layers(created_at, body):
    # 未返回创建时间的旧接口响应不能获得旧单豁免。
    created = github_timestamp(created_at)
    if not created and created_at != "unknown":
        fail("无法解析 issue 创建时间")
    if created and created < github_timestamp("2026-12-21T00:00:00Z"):
        return
    scs = select_issue_scs(body)
    if not scs:
        fail("验收标准缺 SC<n> 编号项")
    for n, text in scs:
        layers = verification_layers(text) or []
        if len(layer_fields(text)) != 1 or len(layers) != 1 or layers[0] not in LAYERS:
            fail(f"SC{n} 必须写一个合法的验证层（验证：{' / '.join(sorted(LAYERS))}）")


def select_layer_problem(sc_text):
    layers = verification_layers(sc_text)
    if layers is None:
        return None
    unknown = [x for x in layers if x not in LAYERS] or ([] if layers else ["（空）"])
    if unknown:
        return f"的验证层「{'、'.join(unknown)}」不认识，只能是 {' / '.join(sorted(LAYERS))}"
    return None


def check(args):
    args, issue_file = pop_issue_file(args)
    stage = None
    if len(args) >= 2 and args[0] == "--stage":
        stage = args[1]
        args = args[2:]
    if stage not in ("open", "ready") or len(args) != 2:
        fail("用法：check-pr-body.sh --stage open|ready <正文文件 | owner/repo#PR号> <owner/repo#号> [--issue-file <issue 正文文件>]")
    src, issue_ref = args
    parse_ref(issue_ref, "issue ")
    source = []
    created_at = pr_info = None
    if not REF_RE.match(src) and not issue_file and stage == "ready":
        issue, history = revision_history(issue_ref)
        _, source = basis_changes(issue_ref, history, select_issue_sc_tokens(issue))
    else:
        issue = issue_body_of(issue_ref, issue_file, source)
    if REF_RE.match(src):
        inputs = order_inputs(issue, issue_ref)
        extended = not inputs.get("video") and (inputs["upstream"] or "## 分工与交接" in issue or needs_order(issue_ref.split("#")[0]))
        fields = "body,createdAt" if stage == "ready" else "body"
        if src.split("#")[0].lower() != inputs.get("pr_repo", issue_ref.split("#")[0]).lower():
            fail("当前 PR 的目标仓或目标分支不符")
        if extended and not issue_file:
            if inputs.get("pr_repo"):
                current_issue, history = revision_history(issue_ref)
                pr_info = task_pull(src, fields + ",baseRefName,headRefOid,isDraft", inputs)
            else:
                pr_info = {}
                current_issue, history = revision_history(issue_ref, src, pr_info)
            if current_issue.replace("\r\n", "\n") != issue.replace("\r\n", "\n"):
                fail("读取期间任务正文已变化，请按原流程重新核对")
            _, source = basis_changes(issue_ref, history, select_issue_sc_tokens(issue))
        else:
            pr_info = task_pull(src, fields + (",baseRefName,headRefOid,isDraft" if extended else ""), inputs)
        if extended and pr_info.get("baseRefName") != inputs["base"]:
            fail("当前 PR 的目标仓或目标分支不符")
        body = (pr_info.get("body") or "").replace("\r\n", "\n")
        # 旧单保留原查询协议。遇到自检戳再取同一份正文和提交，防止两次读取间正文已换。
        if not extended and not inputs.get("video") and any(
                ORDER_LINE_RE.match(line) and "自检" in line for line in strip_comments(body).splitlines()):
            latest = gh_view("pr", src, "body,headRefOid")
            if latest.get("body") != pr_info.get("body") or not latest.get("headRefOid"):
                fail("无法确认自检版本或正文已变，请重新核对")
            pr_info["headRefOid"] = latest["headRefOid"]
        created_at = github_timestamp(pr_info.get("createdAt")) if stage == "ready" else None
    else:
        try:
            with open(src, encoding="utf-8") as f:
                body = f.read()
        except OSError:
            fail(f"读不到正文文件 {src}")
    originals = select_issue_scs(issue)
    issue_scs = dict(originals)
    if len(issue_scs) != len(originals):
        fail("issue 验收标准有重复的 SC 编号")
    if not issue_scs:
        fail(f"issue {issue_ref} 的验收标准没有 SC<n> 编号项，先补齐 issue")

    problems = []
    check_order(body, issue, issue_ref, issue_file, stage, pr_info)
    if "## 分工与交接" in issue:
        body_lines = strip_comments(body).splitlines()
        for title, pattern, rows in handoff_sections(sections(strip_comments(issue))):
            if title in body_lines:
                start, end = handoff_span(body_lines, title, pattern, rows)
                if body_lines[start:end] == rows:
                    continue
            problems.append(f"{title[4:]} 须保留 issue 原文")
    if task_refs(body) != [issue_ref.lower()]:
        problems.append("任务 issue 归属必须唯一")
    text = strip_comments(body)
    lines = [line.strip() for line in text.splitlines()]
    if f"任务 issue：{issue_ref}" not in lines:
        problems.append(f"缺少一行「任务 issue：{issue_ref}」")

    h2 = sections(text)
    full = "改了什么" in h2
    if full:
        for name in SECTIONS:
            if name not in h2:
                problems.append(f"缺「## {name}」段（task-pr/v1）")
            elif not h2[name].strip():
                problems.append(f"「## {name}」段是空的，没有内容写「无」")
        problems.extend(decision_problems(h2.get("定下的决定", ""), stage, created_at))
        sc_text = h2.get("验收对照", "")
        unrun = h2.get("未执行的验证", "")
    else:
        sc_text = sections(text, "### ").get("验收对照")
        if sc_text is None:
            sc_text = ""
            problems.append("目标仓模板的正文里缺「### 验收对照」小节")
        unrun = section_by_prefix(sections(text, "### "), "未执行的验证") or ""

    rows = {}
    for line in sc_text.splitlines():
        m = ROW_RE.match(line.strip())
        if not m:
            continue
        cells = [c.strip() for c in re.split(r"(?<!\\)\|", line.strip())[1:-1]]
        n = int(m.group(1))
        if n in rows:
            problems.append(f"SC{n} 验收对照重复")
        rows[n] = cells
    missing = sorted(issue_scs - rows.keys())
    extra = sorted(rows.keys() - issue_scs)
    if missing:
        problems.append("验收对照缺 issue 里的 " + "、".join(f"SC{n}" for n in missing))
    if extra:
        problems.append("验收对照多出 issue 里没有的 " + "、".join(f"SC{n}" for n in extra) + "（SC 变了先改 issue）")

    for n in sorted(rows):
        cells = rows[n]
        status = cells[1] if len(cells) > 1 else ""
        evidence = cells[2] if len(cells) > 2 else ""
        if n in issue_scs:
            original = issue_scs[n]
            submitted = cells[0] if cells else ""
            if "## 分工与交接" in issue and submitted.replace("**", "") != to_cell(original):
                problems.append(f"SC{n} 须保留 issue 原文")
            expected = verification_layers(original)
            verify_next_step = "下一步：按 issue 原定的验证方式补证据；做不到就发『卡住』说明原因，不要在 PR 里改验证方式或回归标记。"
            if expected is not None and (verification_layers(submitted) != expected
                                         or len(layer_fields(submitted)) != len(layer_fields(original))):
                problems.append(f"SC{n} 验证层须与 issue 相同（{' / '.join(expected)}）。{verify_next_step}")
            if original.count("（回归）") != submitted.count("（回归）"):
                problems.append(f"SC{n} 回归标记与 issue 不一致。{verify_next_step}")
            if {"static", "unit", "contract"}.intersection(expected or []):
                if any("人工手测" in c for c in cells[1:]):
                    problems.append(f"SC{n} 代码验证不能用人工手测替代。{verify_next_step}")
        if status not in STATUSES and not EXTERNAL_ACCEPTANCE_RE.fullmatch(status):
            problems.append(f"SC{n} 状态是「{status}」，只能是 待验证 / 通过 / 未通过 / 人工手测 / 在 owner/repo#PR号 上验收（填写完整仓库和实际 PR 号）")
            continue
        if stage != "ready":
            continue
        if status == "通过" and re.search(r"预跑|须复测|草稿验证", evidence):
            problems.append(f"SC{n} 预跑不能作为最终证据")
        if status in ("待验证", "未通过"):
            problems.append(f"SC{n} 还是「{status}」，不能转 Ready")
        if status == "通过" and evidence in EMPTY_EVIDENCE:
            problems.append(f"SC{n} 写了通过但没有证据（命令 → 结果 → 日志或 CI 链接）")
        elif status == "通过" and not CHECKABLE_EVIDENCE_RE.search(evidence):
            problems.append(f"SC{n} 写了通过，但证据「{evidence}」没有可复核的东西：写反引号括起的命令和结果、http(s) 链接，或「在 owner/repo#号 上验收」（只写「已自测通过」不算）")
        vague = VAGUE_EVIDENCE_RE.search(QUOTED_OR_CODE_RE.sub(" ", evidence))
        if vague:
            problems.append(f"SC{n} 的证据里有「{vague.group(0)}」，写成实际跑的命令、结果或链接")
        layer_problem = select_layer_problem(cells[0] if cells else "")
        if layer_problem:
            problems.append(f"SC{n} {layer_problem}")
        if status == "人工手测" and not re.search(rf"\bSC{n}\b", unrun):
            problems.append(f"SC{n} 是人工手测，「未执行的验证」里要写谁验、何时验")

    if stage == "ready" and full:
        left = [p for p in PLACEHOLDERS if p in text]
        if left:
            problems.append("还有没填的模板占位：" + "、".join(left))

    if problems:
        print(f"❌ PR 正文没对上 issue {issue_ref}（{stage} 档）：", file=sys.stderr)
        for p in problems:
            print(f"  - {p}", file=sys.stderr)
        sys.exit(1)
    for line in source:
        print(line)
    print(f"ok: PR 正文对上 issue {issue_ref}（{stage} 档，{len(rows)} 条 SC）")


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "check-deps":
        order_inputs(sys.stdin.read(), sys.argv[2])
        sys.exit(0)
    if len(sys.argv) == 3 and sys.argv[1] == "check-issue-layers":
        check_issue_layers(sys.argv[2], sys.stdin.read())
        sys.exit(0)
    commands = {"make": make, "check": check, "set": set_evidence}
    if len(sys.argv) < 2 or sys.argv[1] not in commands:
        fail("用法：pr-body.py make|check|set …")
    commands[sys.argv[1]](sys.argv[2:])

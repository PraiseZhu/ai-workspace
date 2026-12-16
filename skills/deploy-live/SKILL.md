---
name: deploy-live
description: 部署项目源码或工作台配置到 live runtime（~/.claude/ 等系统目录）。五台个人设备与云网关的全局规则、技能与四端共享配置优先走 Project ClaudeHome 的 apply-harness-live.mjs / sync-fleet.mjs 统一装配；历史 Project GD 仓仍保留 manifest + backup + ledger 五步部署流程。触发词：部署 live、deploy live、sync live。可加 --yes 跳过用户确认。
category: workflow
priority: high
tools_used:
  - Bash
  - Read
  - Write
  - AskUserQuestion
project: project-gd
---

# deploy-live — 项目部署到 live runtime

> **2026-11-22 跨设备装配说明（优先读）**：五台个人设备的全局规则、`~/.claude`、`~/.codex`、`~/.pi/agent`、`~/.gemini/config` 共享配置与技能挂载，现已统一由 `Project ClaudeHome`（`PraiseZhu/ai-workspace`）的幂等装配器执行：
> - 预览不落盘：`node ~/AI-Agent/Claude/projects/Project\ ClaudeHome/sync/apply-harness-live.mjs --dry-run`
> - 正式装配：`node ~/AI-Agent/Claude/projects/Project\ ClaudeHome/sync/apply-harness-live.mjs`（全设备同步用 `m4-pro` 上的 `sync-fleet.mjs sync [--dry-run]`）。
> 下方 Phase 1–7 的 manifest/ledger 流程仅保留给历史 `Project GD` 兼容归档场景。
> 触发词：`部署 live`、`deploy live`、`sync live`
> 设计来源：抽象自 Project GD `scripts/install-review-route-command.sh` 现有模式（ledger 5 字段校验 + hash 验证），新增 manifest 编排 + backup 层

## 触发条件

用户喊：`部署 live`、`deploy live`、`sync live`

可选参数：
- `--dry-run`：只走 Phase 1-3，不实际写任何文件
- `--yes`：仅跳过 Phase 3 的继续确认，不免 ledger 授权、backup 或验证；参数本身不是目标路径的授权证明
- `--manifest <path>`：覆盖默认 manifest 路径

## 前置约束（v1 GD-only）

1. cwd 必须在 `Project GD/` 或其 worktree 内
2. 必须有 `<project>/.deploy-manifest.jsonl`，否则报错并给模板
3. 必须有 `<project>/baselines/gd-v7-runtime-write-authorizations.jsonl`（GD 现有 ledger）

## 执行流程（7 Phase）

### Phase 1 项目识别 + Preflight

```bash
set -euo pipefail

# 1. 找 Project GD 根目录（支持 worktree）
PROJECT_DIR=""
DIR="$(pwd)"
while [[ "$DIR" != "/" ]]; do
  if [[ "$(basename "$DIR")" == "Project GD" ]]; then
    PROJECT_DIR="$DIR"; break
  fi
  DIR="$(dirname "$DIR")"
done

# worktree fallback：cwd 在 .../Project GD/.claude/worktrees/<name>/ 下
if [[ -z "$PROJECT_DIR" ]]; then
  DIR="$(pwd)"
  while [[ "$DIR" != "/" ]]; do
    if [[ "$(basename "$(dirname "$DIR")")" == "worktrees" ]]; then
      candidate="$(dirname "$(dirname "$(dirname "$DIR")")")"
      if [[ "$(basename "$candidate")" == "Project GD" ]]; then
        PROJECT_DIR="$DIR"  # 用 worktree 当 source root
        break
      fi
    fi
    DIR="$(dirname "$DIR")"
  done
fi

[[ -z "$PROJECT_DIR" ]] && {
  echo "❌ cwd 不在 Project GD 内：$(pwd)" >&2
  echo "   deploy-live v1 仅支持 Project GD。其他项目请等 v2 抽象。" >&2
  exit 1
}
cd "$PROJECT_DIR"

# 2. 检查 manifest
MANIFEST="${MANIFEST_OVERRIDE:-$PROJECT_DIR/.deploy-manifest.jsonl}"
if [[ ! -f "$MANIFEST" ]]; then
  echo "❌ 缺 manifest：$MANIFEST" >&2
  cat >&2 <<'TEMPLATE'

模板（每行一个 artifact，JSON Lines 格式）：

{"source":"commands/review2.md","target":"~/.claude/commands/review2.md","method":"install_script","installer":"scripts/install-review-route-command.sh","installer_args":["--route","review2","--apply"],"ledger_scope":"install_claude_command"}
{"source":"scripts/foo.py","target":"~/.claude/scripts/foo.py","method":"direct_cp","ledger_scope":"sync_script_to_live"}

字段说明：
- source: 相对 project root 的源文件路径
- target: 绝对目标路径（支持 ~/ 展开）
- method: install_script 或 direct_cp
- installer + installer_args: method=install_script 时必填
- ledger_scope: 对应 ledger 中的 scope 字段
TEMPLATE
  exit 1
fi

# 3. 检查 ledger
LEDGER="$PROJECT_DIR/baselines/gd-v7-runtime-write-authorizations.jsonl"
[[ ! -f "$LEDGER" ]] && {
  echo "❌ 缺 ledger：$LEDGER" >&2
  exit 1
}

# 4. manifest JSON 合法性
manifest_lineno=0
while IFS= read -r line; do
  manifest_lineno=$((manifest_lineno + 1))
  [[ -z "$line" || "${line:0:1}" == "#" ]] && continue
  if ! echo "$line" | jq -e . >/dev/null 2>&1; then
    echo "❌ manifest 第 $manifest_lineno 行 JSON 非法：$line" >&2
    exit 1
  fi
done < "$MANIFEST"

# 5. 目标目录可写
for d in ~/.claude ~/.claude/commands ~/.claude/scripts ~/.claude/templates; do
  if [[ -d "$d" && ! -w "$d" ]]; then
    echo "❌ 目标目录不可写：$d" >&2
    exit 1
  fi
done

echo "✓ Phase 1 PASS"
echo "  project: $PROJECT_DIR"
echo "  manifest: $MANIFEST"
echo "  ledger: $LEDGER"
```

### Phase 2 Dry-run 预览（按 manifest 计算 diff）

```bash
deploy_plan=()
total_diff=0
total_new=0
total_same=0

while IFS= read -r line; do
  [[ -z "$line" || "${line:0:1}" == "#" ]] && continue

  source=$(echo "$line" | jq -r .source)
  target=$(echo "$line" | jq -r .target | sed "s|^~|$HOME|")
  method=$(echo "$line" | jq -r .method)
  ledger_scope=$(echo "$line" | jq -r .ledger_scope)

  source_path="$PROJECT_DIR/$source"
  [[ ! -f "$source_path" ]] && {
    echo "❌ source 不存在：$source_path" >&2
    exit 1
  }

  source_hash=$(shasum -a 256 "$source_path" | cut -d' ' -f1)
  if [[ -f "$target" ]]; then
    target_hash=$(shasum -a 256 "$target" | cut -d' ' -f1)
  else
    target_hash="NEW"
  fi

  if [[ "$source_hash" == "$target_hash" ]]; then
    status="SAME"; total_same=$((total_same + 1))
  elif [[ "$target_hash" == "NEW" ]]; then
    status="NEW"; total_new=$((total_new + 1))
  else
    status="DIFF"; total_diff=$((total_diff + 1))
  fi

  deploy_plan+=("$status|$source|$target|$source_hash|$target_hash|$method|$ledger_scope|$line")
done < "$MANIFEST"

# 输出预览表
echo ""
echo "## Phase 2 Dry-run 预览"
echo ""
printf "| %-6s | %-50s | %-10s | %-30s |\n" "Status" "Target" "Method" "Ledger scope"
printf "| %-6s | %-50s | %-10s | %-30s |\n" "------" "------" "------" "------"
for entry in "${deploy_plan[@]}"; do
  IFS='|' read -r status src tgt sh th method scope raw <<< "$entry"
  short_tgt="${tgt#$HOME/}"
  printf "| %-6s | %-50s | %-10s | %-30s |\n" "$status" "${short_tgt:0:50}" "$method" "$scope"
done
echo ""
echo "总计：$total_diff DIFF（更新）/ $total_new NEW（首次）/ $total_same SAME（跳过）"
```

### Phase 3 用户确认（除非 --yes 或 --dry-run）

```bash
if [[ "$total_diff" -eq 0 && "$total_new" -eq 0 ]]; then
  echo "✓ 所有 artifact 已是最新，无需部署"
  exit 0
fi

if [[ "${DRY_RUN:-0}" == "1" ]]; then
  echo "ℹ️  --dry-run 模式，停在 Phase 3 不实际部署"
  exit 0
fi

if [[ "${SKIP_CONFIRM:-0}" != "1" ]]; then
  echo ""
  read -rp "继续部署？[y/n/edit] " ans
  case "$ans" in
    y|Y) ;;
    n|N) echo "已取消"; exit 0;;
    edit) echo "请编辑 manifest 后重试：$MANIFEST"; exit 0;;
    *) echo "未知响应（请输入 y/n/edit），取消"; exit 1;;
  esac
fi
```

### Phase 4 Ledger 授权批量检查 + 追加

先核对本次真实授权是否覆盖当前 manifest 版本、目标路径和 scope，再使用 GD 现有 ledger 的 5 字段（`target_path`、`scope`、`granted_by`、`plan_ref`、`rationale`）。已有对应授权不重复询问；缺少授权只在对应动作前请求，先完成不依赖它的只读准备。旧 ledger 条目或 `--yes` 不能代替当前任务授权。

以下示例承接已核实的授权：`AUTHORIZATION_REF` 为可回溯的当次授权出处；`AUTHORIZED_MANIFEST_SHA256` 为该授权覆盖的 manifest 版本；`AUTHORIZED_TARGETS_JSON` 是授权明确覆盖的 `[{"target_path":"…","scope":"…"}]`。不得仅从 `deploy_plan` 或 `--yes` 自造这些值。变量检查只防缺项和范围漂移，不证明授权来源真实；Agent 仍须核对原始授权。全部目标预检通过后才批量追加缺失条目，不逐 artifact 重问。

```bash
missing_entries=()
authorization_ref="${AUTHORIZATION_REF:-}"
manifest_sha256=$(shasum -a 256 "$MANIFEST" | cut -d' ' -f1)

if [[ -z "$authorization_ref" || "${AUTHORIZED_MANIFEST_SHA256:-}" != "$manifest_sha256" ]]; then
  echo "❌ 缺少本次授权来源或授权覆盖的 manifest 版本不匹配；不追加 ledger" >&2
  exit 1
fi

for entry in "${deploy_plan[@]}"; do
  IFS='|' read -r status src tgt sh th method scope raw <<< "$entry"
  [[ "$status" == "SAME" ]] && continue
  if ! jq -e --arg p "$tgt" --arg s "$scope" 'type == "array" and any(.[]; .target_path == $p and .scope == $s)' <<< "${AUTHORIZED_TARGETS_JSON:-[]}" >/dev/null; then
    echo "❌ 当前授权未覆盖：$tgt ($scope)；不追加 ledger" >&2
    exit 1
  fi
done

for entry in "${deploy_plan[@]}"; do
  IFS='|' read -r status src tgt sh th method scope raw <<< "$entry"
  [[ "$status" == "SAME" ]] && continue

  # 查 ledger（按 target_path + scope 匹配）
  exists=$(jq -s --arg p "$tgt" --arg s "$scope" \
    '[.[] | select(.target_path == $p and .scope == $s)] | length' "$LEDGER")

  if [[ "$exists" -eq 0 ]]; then
    missing_entries+=("$tgt|$scope|$src")
  fi
done

if [[ ${#missing_entries[@]} -gt 0 ]]; then
  echo ""
  echo "需要追加 ${#missing_entries[@]} 条 ledger 授权："
  ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  plan_ref="${PLAN_REF:-deploy-live-skill-$(date +%Y%m%d)}"

  for me in "${missing_entries[@]}"; do
    IFS='|' read -r tgt scope src <<< "$me"
    new_entry=$(jq -nc --arg auth_ref "$authorization_ref" \
      --arg ts "$ts" \
      --arg tp "$tgt" \
      --arg sc "$scope" \
      --arg pr "$plan_ref" \
      --arg src "$src" \
      '{ts: $ts, target_path: $tp, granted_by: "user_explicit_chat_authorization", scope: $sc, plan_ref: $pr, rationale: ("Source: " + $src + "; authorization_ref: " + $auth_ref)}')
    echo "$new_entry" >> "$LEDGER"
    echo "  + $new_entry"
  done
  echo "✓ ledger 已追加（$LEDGER）"
fi
```

### Phase 5 Backup（部署前快照）

```bash
ts=$(date +%Y%m%d-%H%M%S)
backup_dir="$HOME/.claude/.deploy-backups/$ts"
mkdir -p "$backup_dir"

# 写 manifest snapshot 作为回滚参考
cp "$MANIFEST" "$backup_dir/_manifest.jsonl"

backed_up=0
for entry in "${deploy_plan[@]}"; do
  IFS='|' read -r status src tgt sh th method scope raw <<< "$entry"
  [[ "$status" != "DIFF" ]] && continue  # NEW 无需 backup，SAME 跳过

  rel_path="${tgt#$HOME/.claude/}"
  bk="$backup_dir/$rel_path"
  mkdir -p "$(dirname "$bk")"
  cp "$tgt" "$bk"
  backed_up=$((backed_up + 1))
done

echo "✓ Phase 5 backup: $backed_up 个文件 → $backup_dir"

# 保留最近 3 个 backup，旧的删
ls -dt "$HOME/.claude/.deploy-backups/"*/ 2>/dev/null | tail -n +4 | xargs -r rm -rf
```

### Phase 6 部署执行

按 method 分发，第一个失败立即停（不继续部署后续 artifact）：

```bash
deployed=0
for entry in "${deploy_plan[@]}"; do
  IFS='|' read -r status src tgt sh th method scope raw <<< "$entry"
  [[ "$status" == "SAME" ]] && continue

  echo ""
  echo "→ 部署 $src ($status)"

  case "$method" in
    install_script)
      installer=$(echo "$raw" | jq -r .installer)
      readarray -t installer_args < <(echo "$raw" | jq -r '.installer_args[]')
      if ! bash "$PROJECT_DIR/$installer" "${installer_args[@]}"; then
        echo "❌ 安装脚本失败：$installer" >&2
        echo "   已成功部署：$deployed 个；回滚命令见 Phase 8" >&2
        exit 1
      fi
      ;;
    direct_cp)
      if ! cp "$PROJECT_DIR/$src" "$tgt"; then
        echo "❌ cp 失败：$src → $tgt" >&2
        exit 1
      fi
      echo "  cp: $src → $tgt"
      ;;
    *)
      echo "❌ 未知 method: $method" >&2
      exit 1
      ;;
  esac

  deployed=$((deployed + 1))
done

echo ""
echo "✓ Phase 6 完成：$deployed 个 artifact"
```

### Phase 7 Post-deploy 验证（hash 双向校验）

```bash
fail_count=0
verified=0

for entry in "${deploy_plan[@]}"; do
  IFS='|' read -r status src tgt sh th method scope raw <<< "$entry"
  [[ "$status" == "SAME" ]] && continue

  [[ ! -f "$tgt" ]] && {
    echo "❌ 目标缺失：$tgt"
    fail_count=$((fail_count + 1))
    continue
  }

  actual=$(shasum -a 256 "$tgt" | cut -d' ' -f1)
  if [[ "$actual" != "$sh" ]]; then
    echo "❌ hash 不匹配：$tgt"
    echo "   expected (source): $sh"
    echo "   actual (target):   $actual"
    fail_count=$((fail_count + 1))
  else
    verified=$((verified + 1))
  fi
done

if [[ "$fail_count" -gt 0 ]]; then
  echo ""
  echo "❌ Phase 7 FAIL: $fail_count 个文件 hash 不一致"
  echo ""
  echo "回滚命令："
  echo "  cp -r $backup_dir/* $HOME/.claude/"
  exit 1
fi

echo "✓ Phase 7 验证：$verified 个 artifact hash 全部匹配"
```

### Phase 8 报告

```
✅ deploy-live 完成

项目: Project GD (源: $PROJECT_DIR)
Manifest: $MANIFEST

部署统计:
- 已部署: $deployed 个（$total_diff DIFF + $total_new NEW）
- 已跳过: $total_same 个 SAME
- Ledger 新增: ${#missing_entries[@]} 条
- Backup: $backup_dir
- Hash 验证: $verified/$deployed PASS

下一步:
- 运行 live: 直接调用 ~/.claude/ 内的 commands/scripts 验证
- 回滚: cp -r $backup_dir/* $HOME/.claude/
- 删除 backup: rm -rf $backup_dir
```

## Manifest 格式规范

`<project>/.deploy-manifest.jsonl` 每行一个 JSON object，支持 `#` 行注释：

```json
{"source":"commands/foo.md","target":"~/.claude/commands/foo.md","method":"install_script","installer":"scripts/install-foo.sh","installer_args":["--route","foo","--apply"],"ledger_scope":"install_claude_command"}
{"source":"scripts/bar.py","target":"~/.claude/scripts/bar.py","method":"direct_cp","ledger_scope":"sync_script_to_live"}
```

字段：

| 字段 | 必填 | 说明 |
|------|------|------|
| `source` | 是 | 相对 project root 的源文件路径 |
| `target` | 是 | 绝对目标路径（`~/` 自动展开） |
| `method` | 是 | `install_script` 或 `direct_cp` |
| `installer` | method=install_script | 相对 project root 的安装脚本路径 |
| `installer_args` | method=install_script | 数组形式的脚本参数 |
| `ledger_scope` | 是 | ledger 中匹配的 scope 值 |

## 与 GD 现有机制的关系

| 机制 | GD 现状 | skill 增量价值 |
|------|---------|--------------|
| Preflight (cwd/manifest/ledger) | install script 局部检查 | **跨 artifact 编排前置** |
| Dry-run 预览 | install script `--apply` 缺省即 dry-run | **聚合所有 artifact 一次性预览** |
| 用户确认 | 无 | **新增** |
| Ledger 5 字段校验 | install script python 块 | **复用 GD 校验逻辑，新增缺失批量追加** |
| Backup | 无 | **新增**（v8 部署没 backup，回滚靠 git） |
| 部署执行 | install script `cp` 或手动 cp | **manifest 驱动统一编排** |
| Hash 验证 | install script 单文件 | **manifest 全量验证** |
| 报告 | install script 单条输出 | **聚合报告 + 回滚命令** |

## 不要做的事

- ❌ 不要部署非 Project GD 项目（v1 限制，会 exit 1）
- ❌ 不要跳过 backup（即使 DIFF=0 也要建空 backup 目录占位，方便审计）
- ❌ 不要跳过 hash 验证（Phase 7 是部署成功的最后判据）
- ❌ 不要静默追加 ledger（Phase 4 必须输出每条 entry 让用户看到）
- ❌ 不要在没有 `--yes` 时跳过 Phase 3 确认
- ❌ 不要在 Phase 6 失败时继续部署后续 artifact（fail-fast）
- ❌ 不要修改 GD 现有 install script 的行为（skill 是编排层，不动底层）

## 失败模式

| 场景 | 行为 |
|------|------|
| cwd 不在 Project GD | exit 1，提示 v1 限制 |
| 缺 `.deploy-manifest.jsonl` | exit 1，打印模板 |
| 缺 ledger | exit 1 |
| manifest JSON 非法 | exit 1，指出行号 |
| 目标目录不可写 | exit 1 |
| source 文件不存在 | exit 1，指出 manifest 项 |
| 用户 Phase 3 选 n | exit 0，无任何变更 |
| 安装脚本失败 | exit 1，已部署的不回滚（手动用 backup） |
| Phase 7 hash 不匹配 | exit 1，输出回滚命令 |

## 已知限制（v2 待办，不在 v1 范围）

- 只支持 Project GD，硬编码 ledger 路径
- 不支持回滚命令（用户手动 cp -r backup）
- 不支持多环境（只部署到 ~/.claude/，无 staging）
- 不支持原子 swap（cp 是非原子的，中途断电可能半生不熟）
- 不支持 schema migration（manifest 文件类，不涉及 state 变更）

## 测试方式（v1 验收）

```bash
# 1. 干跑预览（不实际写）
cd /path/to/Project\ GD
DRY_RUN=1 bash <(claude --print '部署 live')

# 2. 完整流程（带确认）
bash <(claude --print '部署 live')

# 3. 自动确认
SKIP_CONFIRM=1 bash <(claude --print '部署 live --yes')
```

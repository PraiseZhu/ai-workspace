#!/usr/bin/env bash
# cindy-pr-preflight —— 本地复刻 makecindy/cindy 云端 client-ci 的 verify-checks(除 device-link 冒烟)和 Linux 单测。
# 全绿 = 云端 verify 必绿(同命令同顺序);任何一步红,云端也必红,就地修完再 push。
#
# 用法:
#   preflight.sh          # 全量(与云端完全一致,含 test:unit,约 3-5 分钟)
#   preflight.sh --fast   # 快检(跳过 test:unit,约 1 分钟;push 前仍需跑一次全量)
#
# 退出码: 0 全过 / 1 有失败 / 2 环境不对(不在 cindy 仓)

set -u

FAST=0
[[ "${1:-}" == "--fast" ]] && FAST=1

# ── 定位仓库根(支持在 worktree / 子目录中执行) ──────────────────────────
ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || { echo "✗ 不在 git 仓库内"; exit 2; }
if [[ ! -f "$ROOT/.github/workflows/ci.yml" ]] || ! grep -q "client-ci" "$ROOT/.github/workflows/ci.yml" 2>/dev/null; then
  echo "✗ 当前仓库不是 cindy(找不到 client-ci 工作流)"; exit 2
fi
cd "$ROOT" || exit 2

# ── Node 版本对齐 .nvmrc(云端 CI 用 .nvmrc 的大版本;本机默认 node 大版本不同、但装了对应 Homebrew node@N 时切过去)──
WANT_MAJOR="$(sed -E 's/^v?([0-9]+).*/\1/' .nvmrc 2>/dev/null | head -1)"
HAVE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null)"
if [[ -n "$WANT_MAJOR" && "$WANT_MAJOR" != "$HAVE_MAJOR" ]]; then
  for d in "/opt/homebrew/opt/node@$WANT_MAJOR/bin" "/usr/local/opt/node@$WANT_MAJOR/bin"; do
    if [[ -x "$d/node" ]]; then export PATH="$d:$PATH"; break; fi
  done
  echo "  Node: .nvmrc 要 $WANT_MAJOR,默认是 ${HAVE_MAJOR:-无},本次用 $(node -v 2>/dev/null)"
fi

# ── 环境前置(云端 verify 的 checkout/install 等价物;worktree 常见坑) ──────
echo "── 环境前置检查 ──"
# 2026-08-11 #2373 起协议包已并入仓内,不再是子模块;只有仍声明该子模块的旧分支才需要补齐
# (否则这一步对每个新分支都 exit 1,盯梢的修复永远推不上去)。
if grep -qs 'path = cindy-protocol' .gitmodules && [[ ! -f cindy-protocol/packages/slack-hook-protocol/package.json ]]; then
  echo "  cindy-protocol submodule 未初始化,自动补齐(缺它会挂约 77 个测试文件)…"
  git submodule sync -- cindy-protocol >/dev/null 2>&1
  git submodule update --init --force --recursive -- cindy-protocol || { echo "✗ submodule 初始化失败"; exit 1; }
fi
# 云端每次都全新安装。本地 node_modules 落后于 pnpm-lock.yaml 时会缺包(2026-10-25 test:guard 报
# Cannot find package '@modelcontextprotocol/ext-apps/server'),所以每次都按锁文件对齐;已是最新时几秒内结束。
echo "  按 pnpm-lock.yaml 对齐依赖…"
pnpm install --frozen-lockfile --prefer-offline >/dev/null || { echo "✗ pnpm install --frozen-lockfile 失败"; exit 1; }

# ── 是否动了 SQLite migration(决定 db:validate / migration-replay 是否必跑) ──
BASE_REF="origin/main"
git fetch origin main --quiet 2>/dev/null || true
MIGRATION_CHANGED=0
if git diff --name-only "$BASE_REF"...HEAD 2>/dev/null | grep -qE '^apps/desktop/(drizzle/|src/main/localDb/schema)'; then
  MIGRATION_CHANGED=1
fi
# 未提交改动也算
if git status --porcelain 2>/dev/null | grep -qE 'apps/desktop/(drizzle/|src/main/localDb/schema)'; then
  MIGRATION_CHANGED=1
fi

# ── 逐步执行(run-all,不因单步失败中断,最后汇总) ──────────────────────────
declare -a NAMES RESULTS
run_step() {
  local name="$1"; shift
  local start=$SECONDS
  echo ""
  echo "── [$name] $* ──"
  if "$@"; then
    RESULTS+=("pass $((SECONDS - start))s")
  else
    RESULTS+=("FAIL $((SECONDS - start))s")
  fi
  NAMES+=("$name")
}

# 顺序与云端 client-ci 的 verify-checks 一致(2026-10-25 对齐 makecindy/cindy main)。
# 只有 device-link 冒烟依赖额外编译和设备环境,本地不跑,以云端为准。
run_step "check:test-hygiene"      pnpm check:test-hygiene
run_step "test:runner"             pnpm test:runner
run_step "test:guard"              pnpm test:guard
run_step "check:design-colors"     pnpm check:design-colors --base-ref "$BASE_REF" --head-ref HEAD
run_step "check:design-inventory"  pnpm check:design-inventory
run_step "check:endpoints"         pnpm check:endpoints
run_step "check:i18n"              pnpm check:i18n
run_step "check:brand-terminology" pnpm check:brand-terminology
run_step "check:i18n-glossary"     pnpm check:i18n-glossary
run_step "typecheck:desktop"  pnpm --filter desktop typecheck
run_step "typecheck:mobile"   pnpm --filter mobile typecheck

if [[ $MIGRATION_CHANGED == 1 ]]; then
  ( cd apps/desktop && XDT_MIGRATION_BASE_REF="$BASE_REF" true )
  run_step "db:validate"       env XDT_MIGRATION_BASE_REF="$BASE_REF" pnpm --filter desktop db:validate
  run_step "migration-replay"  pnpm --filter desktop test:migration-replay
else
  echo ""
  echo "── [db:validate / migration-replay] 跳过(本分支未改 schema/migration) ──"
fi

if [[ $FAST == 1 ]]; then
  echo ""
  echo "── [test:unit] --fast 跳过(⚠ push 前必须跑一次全量,这是 AGENTS.md 硬门禁) ──"
else
  run_step "test:unit"         pnpm test:unit
fi

# scheduler-guard 已知上游 bug:scheduler-ci-guard.mjs 用 URL.pathname 算仓库根,
# 路径含空格时变 %20 → grep 规则静默空转 + lint 子进程 spawn 失败(exit null)。
# 云端路径无空格不触发;本地(Project CINDY 含空格)兜底直跑它包装的 lint,
# grep 规则以云端为准。上游修复 = fileURLToPath 一行,待提独立小 PR。
if [[ "$ROOT" == *" "* ]]; then
  echo ""
  echo "── [scheduler-guard] 路径含空格,guard 上游 bug 会误报;兜底直跑其包装的 lint ──"
  run_step "scheduler-guard*"   pnpm --filter @cindy/maker-scheduler lint
else
  run_step "scheduler-guard"    pnpm ci:scheduler-guard
fi
run_step "mobile:scope"       pnpm --filter mobile test:scope

# ── 汇总 ────────────────────────────────────────────────────────────────
echo ""
echo "════════ cindy-pr-preflight 汇总 ════════"
FAILED=0
for i in "${!NAMES[@]}"; do
  r="${RESULTS[$i]}"
  [[ "$r" == FAIL* ]] && FAILED=1
  printf "  %-22s %s\n" "${NAMES[$i]}" "$r"
done
if [[ $FAST == 1 ]]; then
  echo "  test:unit              SKIPPED(--fast,push 前需补跑全量)"
fi
echo "═════════════════════════════════════════"
if [[ $FAILED == 1 ]]; then
  echo "✗ 有失败步骤——云端 verify 必红,先修再 push。"
  exit 1
fi
if [[ $FAST == 1 ]]; then
  echo "△ 快检通过。push 前请再跑一次不带 --fast 的全量。"
else
  echo "✓ 全绿。verify 侧可以放心 push;Greptile 侧另行对抗性 review(见 SKILL.md)。"
fi
exit 0

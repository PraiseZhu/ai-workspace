# Project AKB2 E2E bugfix goal

来源：Orca Lead bug 汇总。

## 成功标准

- SC-P0：修复 `src/akb2/quality/grader.py` strict structured output schema；递归断言每个 `additionalProperties:false` object 的 `required == properties.keys()`；`pytest -m proposal_mode`、默认 `pytest`、`ruff check src tests` 通过。
- SC-P1a：修复 `scripts/deploy-mac-mini.sh` launchctl bootout/bootstrap 竞态；`bash -n` 和实际重部署通过。
- SC-P1b：部署依赖门加入 defuddle fail-closed 检查；缺失时报错、存在时通过；文档补 defuddle 包名/版本。
- SC-P3：修复或干净跳过 `config/main_sources.yaml` 的 anthropic-engineering 404 feed；intake discovery 不再报该源 `discovery_error`。

## 边界

- 不动 `AKB2_AUTO_PROMOTE`，不改 launchd 注册状态。
- 不改无关代码。
- 不用 `git add -A` / `git add .`。
- 不提交 `plans/gd/**` 或 `_tmp/debug/**`。

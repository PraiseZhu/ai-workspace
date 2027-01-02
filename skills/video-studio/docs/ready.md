# 开拍前全片就绪检查（ready）

签开拍（`g0`）前一次性核对全片共用的管线前提与开拍前能力就绪三块（真实路由验片能力、代表性样片清单、签批承接演练），避免开拍后才发现特写对照图缺失、手部对照题命中率低、人物考卷样本不足或开拍前额度超限。命令全程只读，**不自动派验片员试答，不向片子目录、资料库、批准库或状态目录写入任何文件**。

## 命令用法

```sh
node skills/video-studio/scripts/vs.mjs ready --film <片子目录> --gate g0 [--trials <试答记录文件>] [--carryover-report <签批承接演练报告>] [--json]
```

- `--trials <试答记录文件>`（可选）：只读加载预拍试答记录（JSON 数组、`{ "records": [...] }` 或 JSONL，每条含 `category`、`valid` 及可选 `route`、`canary`、`canary_item`、`model_readback`）。未传时若片内存在 `qc/readiness-trials.jsonl` 会自动只读加载，并合并片内既有 `qc/<镜>/v<N>/vision-records.jsonl` 与 `program.json`。
- `--carryover-report <签批承接演练报告>`（可选）：只读加载隔离快照签批承接演练报告（JSON）。未传时若片内存在 `review/evidence/approval-carryover.json` 或 `rehearse` 报告内含 `approval_carryover` 字段会自动只读加载。

## 一、管线检查（`checks`）

以下三项复用既有判据：

1. **特写角色独立对照图**（`checks.face_references`，复用 `qc-vision.mjs` 特写出包判据）：
   - 扫描 `shots.json` 中所有 `face_closeup: true` 的镜头，按正式出特写验片包同一逻辑解析目标角色并剔除同系列 `likeness-<系列>` 活跃考题的同源图。
   - 目标角色没有已登记参考图（或特写镜 `characters` 为空数组）时记 `NO_CHARACTER_REFERENCE`；已登记参考图全部与活跃考题同源、剔完后无独立对照图时记 `NO_INDEPENDENT_REFERENCE`。
   - 逐项列出镜号、角色、错误码与原因。
2. **所需考卷在本片验片路由上可信**（`checks.exams`，复用 `qc-vision.mjs` 考卷推导、`requiredQcRoutes` 与 `exam.mjs` 可信读取）：
   - 按镜头标记推出所需看图考卷：`hands_visible` 需要 `hands`，`face_closeup` 需要 `likeness-<系列>`。新片的脸部特写即使看不到手，也要检查 `hands`，与正式验片一致。
   - 按片子模式确定本片会派的验片路由：
     - **新片**：只核对 `video-qc-b`（Muse 通过当前题库即可，不因 `video-qc` 未考或未通过报错）。
     - **迁入片 / 旧片双路策略**：核对 `video-qc` 与 `video-qc-b`（若存在 `qc/policy.json`，按同一验签与覆盖规则读取）。
   - 旧片按 `workers.jsonl` 中每个验片席位最近一次托管登记识别改派。登记为 `video-qc-q` 时，按原席位报告结果，用 Qwen4 当前题库的两集成绩核验。未登记改派、已撤销或已换回原阵容时，沿用原路由。仅有备用成绩不会自动切换席位。
   - 两席都改派 Qwen4 时须有不同会话和覆盖相关镜头的已签同模型裁定约定。正式验片仍须核实实际模型和裁定结果。开拍后如有改派，需按新登记重新检查。
   - `likeness-<系列>` 在用走样题少于 10 道时，路由状态为 `insufficient_sample`（附 95% Clopper-Pearson 置信区间），**不作为阻断管线的硬停错误**，而是记入 `checks.exams.insufficient_sample_suites` 与能力块风险及待主控处置项。
   - 其余非 `trusted` 状态（未考、`untrusted`、撤题过期、漏覆盖新题或双路模型不独立）仍作为管线阻断项列出考卷名、路由与原因。
3. **开拍前出图额度**（`checks.pre_budget`，复用 `pre-budget.mjs`，**始终硬停**）：
   - 按跨版本去重后的 `receipts.jsonl` 任务数对照默认上限与已验签的 `budget` 加额，超限或回执格式损坏即判不通过并退出 `2`，绝不放行。

> 说明：开拍前尚无法列出后续每张下单输入，外传白名单覆盖检查不在 `ready` 内，仍在下单时逐张由 `egress check` 核对。

## 二、开拍前能力就绪三块（只报风险与待主控处置项，不拦签开拍）

除额度等管线硬停外，以下三块不达标只输出风险清单（`risks`）、待主控处置项（`pending_dispositions`）与建议先停的镜头类型（`paused_shot_types`），**不把退出码拉成 `2`，也不把风险报告当成能力已就绪**（只要存在任意风险，`capability_ready` 必为 `false`、`status` 为 `ready_with_risks` 或 `blocked`）：

1. **能力块（`capability`）**：
   - 覆盖四类验片：`hands`、`likeness`、`motion`、`program`（按本片镜头标记判断是否涉及；不涉及的类别标 `not_applicable`）。其中片内 `qc/<镜>/v<N>/program.json` 仅在 `kind === "video"` 或 `checks` 显式含 `motion` / `video_motion` / `camera_motion` 键时计入 `motion` 试答，关键帧 `program.json` 不冒充运动检测。
   - **达标线（按本片实际路由逐路核对并按 `route + pack_id` 去重）**：
     - 真实路由试答包数：本片每条必需路由均 **≥ 5 个不重复包**（`CAPABILITY_THRESHOLDS.min_trial_packs = 5`）；非本片路由的试答与对照题记录会被忽略（记入 `off_route_packs_ignored`），重复 `pack_id` 仅计一次（记入 `duplicate_packs_skipped`）；
     - 答卷有效率：综合与每条必需路由均 **≥ 90%**（`CAPABILITY_THRESHOLDS.valid_rate = 0.9`）；
     - 对照题命中率（`hands` / `likeness`）：对资料库 `canary-health.json`、片内 `qc/*/v*/vision-records.jsonl` 与试答记录三类来源统一按本片必需路由筛选并按 `route + pack_id + 题号` 跨来源去重后聚合（非本片路由与跨来源重复观测不计入命中率，分别记入 `off_route_ignored` / `duplicate_skipped`）；须存在有效对照题观测，且综合命中率与单题命中率均 **≥ 90%**（`CAPABILITY_THRESHOLDS.canary_hit_rate = 0.9`）、无停抽待复核题；若无任何本片路由对照题观测（`hit_rate === null`）记 `CANARY_EVIDENCE_MISSING`，绝不判能力已就绪。
   - 只读读取资料库 `canary-health.json`（若片内已有 `qc/*/v*/vision-records.jsonl` 则做内存只读重放，绝不落盘），复用 `exam.mjs` 按会话去重的每题命中率、停抽状态与 `likeness` 样本不足（`insufficient_sample`）及 95% 置信区间。
   - 任一涉及类别不达标时，列出具体错误码（`CANARY_HIT_RATE_LOW`、`CANARY_EVIDENCE_MISSING`、`EXAM_INSUFFICIENT_SAMPLE`、`TRIAL_VALID_RATE_LOW`、`TRIAL_PACKS_INSUFFICIENT`、`EXAM_UNTRUSTED`）、实测数据、受影响镜头，并在 `pending_dispositions` 与 `paused_shot_types` 中按实际受影响镜头标记写明哪类镜头先停（如 `hands_visible`、`face_closeup`、`camera_move`；新片仅由 `face_closeup` 触发 `hands` 时按 `face_closeup` 报停），其余非受影响镜头照常开拍。
2. **代表性样片清单（`representative_samples`）**：
   - 直接复用 `plan.mjs`（`planFilm`）对本片选出的高风险样本镜头（`sample_shots`）、高风险镜头类型（`high_risk_shot_types`）与风险构成（`high_risk_categories`），保证与 `vs.mjs plan` 选出的高风险镜头类型完全一致。
   - 只读核对 `qc/<镜>/v<N>/report.json`，统计样本镜头是否已跑完「出图→验片→视频→验片」闭环；未全部跑通时记 `REPRESENTATIVE_SAMPLES_INCOMPLETE` 风险与待主控处置项，不拦签开拍。
3. **签批承接演练结果（`approval_carryover`）**：
   - 只读核对隔离快照上「补登参考图（`adopt_character_ref`）」「单镜升版（`single_shot_upgrade`）」两次演练是否均通过且 `g0` 与外传（`egress`）签批均可验签，并强制校对报告包含合法 64 位十六进制 `film_json_sha256` 且与当前 `film.json` 一致；同时附当前在盘 `g0`/`egress` 验签状态与 `rehearse verify` 只读摘要。
   - 未演练、缺指纹绑定、演练失败或报告过期时分别记 `APPROVAL_CARRYOVER_NOT_VERIFIED` / `APPROVAL_CARRYOVER_UNBOUND` / `APPROVAL_CARRYOVER_FAILED` / `APPROVAL_CARRYOVER_STALE` 风险与待主控处置项，不拦签开拍。

## 退出码

| 退出码 | 含义 |
|---|---|
| `0` | 管线前提（含开拍前额度）全部通过，允许继续签 `g0`。当 `capability_ready === true`（`status === "ready"`）时表示三块能力也全部达标；当 `capability_ready === false`（`status === "ready_with_risks"`）时表示存在能力/样片/签批承接风险，须按 `pending_dispositions` 与 `paused_shot_types` 处置，**不可视为能力已就绪** |
| `2` | 管线阻断项不通过（含特写对照图缺失、考卷 `untrusted`/`pending_retest` 等非样本不足错误、或开拍前额度超限/损坏），逐项输出镜号、角色、考卷、路由和原因，阻止签 `g0`；此时若自动发现的片内试答/演练证据文件损坏，会附带 `CAPABILITY_READ_ERROR` / `APPROVAL_CARRYOVER_READ_ERROR` 诊断风险并**保留退出码 `2`**，不被退出 `1` 掩盖 |
| `1` | 参数有误，或读不到片子目录、`film.json`、`shots.json`、`bible.json`、资料库、考卷清单/可信表，或显式 `--trials`/`--carryover-report` 损坏，或在无管线硬停时自动发现的片内试答/演练报告损坏 |

## 与 `intent check`、`rehearse verify` 的先后顺序

签发 `g0` 开拍批准前，建议按以下顺序逐项收口（每一步都过再进下一步）：

1. **`vs.mjs intent check --film <目录> --gate g0`**：先确认用户原话逐条已落实或有本人更改依据，避免带着未定需求演练或备图。
2. **`vs.mjs ready --film <目录> --gate g0 [--json]`**：核对管线前提并产出能力块、代表性样片清单与签批承接演练报告；管线阻断（退出 `2`，含额度不足）必须先补齐再重跑，仅能力风险（退出 `0`、`status="ready_with_risks"`）由主控写明先停的镜头类型与处置措施，其余镜头照常开拍。
3. **`vs.mjs rehearse verify --film <目录>`**：核验隔离复制品的制作段演练报告（脚本版本与 `film.json` 指纹都对得上；注意复制品演练里的模拟考卷成绩只验证流程可执行，不能替代第 2 步对真实资料库考卷可信度与对照题命中率的核对）。
4. 管线均退出 `0` 且主控对能力风险项写清处置后，再签发 `g0`。

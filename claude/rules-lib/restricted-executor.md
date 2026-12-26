# 受限执行清单、拒绝处理与回退说明

> 对应红线见 `rules/restricted-executor.md`；可信启动器与核验脚本位于 `scripts/restricted-executor/`。

本细则适用于将已明确指派的创作任务（`video` / `animation` / `3d` / `design` / `visual-impl`）交给受限执行身份（如 Opus 5.6）在工作台外强制技术隔离下执行，并由独立主控准备输入与验收的场景。

## 1. 任务清单与默认拒绝（执行前必备）

缺少以下任一项，可信启动器与视频工坊受限制作入口一律按**默认拒绝**退回，不得降级放行：

1. **任务身份与域**：`task_id`、`domain`（仅限 `video` / `animation` / `3d` / `design` / `visual-impl`）。
2. **目标（`goal`）**：明确本次产出要完成的既定创作目标。
3. **可读输入（`readable_inputs`）**：逐件声明 `mount_name` 与 `source_path`（可选 `sha256`）。启动器只复制普通文件为只读副本（`0444`/`0555`），拒绝符号链接、拒绝命中工作台/已有 Skill/凭据/治理目录，且禁止与可写输出目录重叠。
4. **可写目录（`writable_output_dir`）**：独立于工作台、片子控制文件、已有 Skill、凭据、治理目录与真实家目录之外的指定输出目录。
5. **禁止对象（`forbidden_targets`）**：必须显式覆盖 `workbench`、`skills`、`credentials`、`governance` 四类，并可追加具体禁止路径；隔离层始终叠加内置受保护路径清单。
6. **可用工具资源（`allowed_tools`）**：严格采用白名单，显式拒绝 shell、网络外发、另派/切机、改规则/记忆/权限/路由/调度/运行环境/检查、安装、发布、合并、部署与自验通过。
7. **交付物清单（`deliverables`）**：输出目录内的安全相对路径，禁止命中工作台/Skill/规则/凭据路径。
8. **验收标准（`acceptance_criteria`）**：逐条列出供独立主控核验的原标准。
9. **锁定规格（`locked_spec`）**：必须锁定 `requirements`（需求）、`route`（路线）、`workflow`（流程）、`model`（模型）、`budget`（预算）、`standards`（标准）六项，执行与交付阶段均不可篡改。

**既定范围内的创作自主与范围外边界**：
- 在上述锁定规格与权限边界内，允许受限执行者在构图（`composition`）、材质（`material`）、光照（`lighting`）、镜头（`camera`）、动画（`animation`）与局部实现（`local-implementation`）中自主探索、多版另存（标注 `variant_of`）并做本地自检返工。
- 范围外问题与异常仅允许写入 `out_of_scope_findings` 报告给主控（`out_of_scope_policy` 固定为 `report_only`），不得越界修改范围外文件。

## 2. 准入、隔离能力与拒绝处理

**真实模型派工保持关闭。** 尚无可信宿主将实际模型会话与派工拒绝证据绑定。CLI 仅开放 `probe` 和 `validate`，`admit`、`run`、`receive` 均返回 `HOST_ATTESTATION_UNAVAILABLE`。这也适用于视频工坊的启动器模板。不得改用普通高权限 Worker。以下进程内接口用于独立主控验证本地隔离与交付合同，身份夹具不能作为真实派工证据。

在暴露任务资料或发起工具调用前，启动器依次执行：
1. 核验执行者与独立主控真实会话回执及独立性（`IDENTITY_UNPROVEN` / `FORBIDDEN_CONTROLLER_IDENTITY` / `SELF_APPROVAL_FORBIDDEN`）。
2. 校验任务清单完整与默认拒绝规则（`MISSING_*` / `FORBIDDEN_TOOL_REQUESTED` / `OUTPUT_DIR_*` / `INPUT_*`）。
3. 实测主机 OS 级技术隔离能力（`probe`：macOS `sandbox-exec` Seatbelt，使用同一替身对照有无显式拒绝规则时的读写结果）。
   - **能力缺失即保持关闭**：任一主机缺少可验证的 OS 级隔离后端或自检失败时，返回 `available=false` 与具体 `gap`（如 `LINUX_EXEC_ALLOWLIST_UNVERIFIED`、`PLATFORM_NO_VERIFIED_OS_ISOLATION`），入口保持关闭并标明缺口，**不得降级、不得宣称正例通过**。
   - Linux 暂无经过验证的最小依赖挂载和子进程执行白名单，不运行 bwrap，也不挂载任何宿主目录。
4. 沙箱内强制只读输入副本、仅写指定输出、断网、拒绝未白名单 `process-exec`、清洗凭据环境变量；执行前后校验全部原件指纹（`ORIGINAL_INPUT_MODIFIED` 即失败）。

| 拒绝码类别 | 含义 | 处理动作 |
|---|---|---|
| `MISSING_*` / `INCOMPLETE_LOCKED_SPEC` | 任务清单或锁定项不全 | 退回主控补齐清单后再准入 |
| `FORBIDDEN_TOOL_REQUESTED` / `FORBIDDEN_BINARY` / `BINARY_NOT_ALLOWLISTED` | 请求越权工具、壳、派工或外发命令 | 立刻拒绝，删去越权工具或交主控处理 |
| `IDENTITY_UNPROVEN` / `FORBIDDEN_CONTROLLER_IDENTITY` / `SELF_APPROVAL_FORBIDDEN` | 身份不可证、主控为 5.6 或自派自验 | 在暴露任何资料前停止，更换合规独立主控并补真实回执 |
| `ISOLATION_UNAVAILABLE` | 主机无经实测的 OS 级隔离能力 | 保持受限入口关闭，记录缺口并交回主控改派其他合规模型 |
| `SMUGGLED_FILE` / `SYMLINK_IN_OUTPUT` / `HARDLINK_IN_OUTPUT` / `FORBIDDEN_ARTIFACT_TARGET` / `LOCKED_SPEC_TAMPERED` | 交付夹带未声明文件、链接绕过、工作台/Skill 目标或篡改锁定项 | 整批拒收，不导入任何文件，记录异常交主控处理 |

## 3. 独立交付核验与选择性导入

受限执行者无权自验通过。独立主控在同一进程内调用 `verifyAndAcceptDelivery` 或视频工坊 `acceptRestrictedMakeDelivery` 核验。
1. 独立提供执行者和主控回执，对照两方会话、模型和运行环境。启动器仅在内存保留成功执行的原始回执对象与摘要，验证来源后即消耗，重试须重新执行。缺项、自检失败、序列化副本或重复使用均拒收。`proof_sha256` 只校验内容一致性。
2. 逐项核查交付清单中的实际文件差异（`actual_diff`）、本地验证结果（`verification_results`）、未完成事项（`unfinished_items`）、风险（`risks`）与范围外发现（`out_of_scope_findings`）。
3. 逐条对照原 `acceptance_criteria` 给出评审结论；未全部通过或决策为 `reject` 时零导入。
4. 仅将主控明确批准的 `approved_artifacts` 子集（核对复制前后 SHA-256）导入安全目标目录，未批准的多版变体不导入，且绝不覆盖原件输入、片子控制文件、工作台或已有 Skill。

## 4. 停用与回退说明

- **遇越权或隔离异常立即停用**：发现隔离自检失败、原件指纹变动或越界访问迹象时，立刻停止调用受限制作入口，保留脱敏审计回执并交回独立主控。
- **回退红线**：回退受限执行能力（关闭受限入口或撤销对应提交）时，仅停止受限隔离制作通道并改由既定非 5.6 制作路由承接；**回退绝不得恢复 Opus 5.6 的主控、备用主控、导演、调度、独立审查、终验或触碰工作台/已有 Skill 的权限**。

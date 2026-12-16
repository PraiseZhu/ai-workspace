# Mivo 取证导航

本表用于找入口，每次仍以受检提交的 AGENTS、实际注册与调用链为准。不要把此表当部署状态，也不要复制维护者名单或模型路由。

| 范围 | 仓库与入口 |
|---|---|
| 画布业务、生成、渲染、状态 | `xindong/mivo-canvas-plugin` 的 `src/`、`shared/` |
| 插件启动、面板桥、工具/卡片 | 同仓 `cindyplugin/`，调用共享业务 |
| 配方、插件后端 | 同仓 `server/<公司仓文件>` 的实际注册，再读具体路由 |
| 主站及其它主站服务 | `xindong/mivo-canvas`；PG、Eagle、生成代理不自动算插件能力 |
| Electron/WebView/Host | `makecindy/cindy`；跨仓取证各记 SHA |
| 公司市场分发 | `xindong/cindy-xd-plugin`；不是画布业务源码真源 |

先按 issue 所属仓选列；跨仓分别记录 SHA。新仓 `xindong/cindy-mivo-plugin` 的目录对照如下（以受检提交的 `docs/upstream-sync.md` 为准）：

| 范围 | 老仓 | 新仓 |
|---|---|---|
| 画布业务与编辑器 | `src/`、`src/canvas/` | `modules/canvas/src/workspace/`、`modules/canvas/src/workspace/editor/` |
| 画布共享协议 | `shared/` | `modules/canvas/src/contracts/` |
| Cindy 页端与画布后台 | `cindyplugin/src/`、`cindyplugin/<公司仓文件>` | `modules/canvas/src/cindy/`、`plugin/runtime/canvas/` |
| 面板与后台能力 | `cindyplugin/`、`server/<公司仓文件>` 下以实际注册为准 | `modules/panel/src/`、`modules/shared/` 与 `plugin/` 下以实际入口为准；没有独立画布后端 |
| 设计、产品规则、技术契约 | `cindyplugin/DESIGN.md`、`docs/` | `docs/design-system.md`、`modules/canvas/docs/product-rules/`、`modules/canvas/docs/decisions/` |
| 画布检查与 PR | `scripts/ci/`、`docs/pr/`、`agent-use/docs/pr-rules.json` | `modules/canvas/tooling/ci/`、`modules/canvas/docs/pr/`、`.github/workflows/checks.yml`；审查规则按受检提交核对 `.github/mivo-review/pr-rules.json` |

下面是老仓的具体入口；新仓按上表找对应契约，先核对文件是否迁入。按问题读取，不一次通读全仓：

- 保存/恢复/删除/迁移：`docs/decisions/library-canvas-store-overview.md`、`docs/decisions/library-canvas-store.md`。
- 图片原件/导入/落盘：`docs/ops/image-store-library-default.md`。`store/` 档案与 `assets/` 原件分开；显示缓存、生成完成不等于原件耐久保存。
- 生成/重试/取消/落点：`docs/decisions/generation-activity-contract.md`、`generation-placement-contract.md`、`canvas-work-view-contract.md`。
- 面板/设置/卡片：`cindyplugin/DESIGN.md` 及对应生产入口。
- 诊断：`docs/development-logging.md`；运行数据只读当前问题已授权范围。
- 发布/安装：`docs/ops/plugin-release.md`。源码合并、构建、分发、上架、用户安装分别取证。
- PR/CI/审查规则：`CONTRIBUTING.md`、`agent-use/docs/pr-rules.json` 和真实 workflow。不要为评估启动 bug-doctor、状态机、发布或播报脚本。

地图或旧文档可以导航，但可能过期、截断或只做文本近似。跨仓没有权限时写明影响，不以“本仓没搜到”推断整个产品不存在该能力。

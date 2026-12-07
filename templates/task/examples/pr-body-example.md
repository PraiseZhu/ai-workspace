任务 issue：example-org/demo-app#12
Closes example-org/demo-app#12

## 改了什么

素材库的筛选菜单现在会记住上次的选择：关掉面板、刷新页面、重启应用后再打开，还是上次选的那一项。

- **记住选择**：选了「只看图片」，下次打开素材库直接是「只看图片」，不用再选。
- **读不出来就回到「全部」**：存的值坏了或来自旧版本时，菜单显示「全部」，不弹错误。

## 界面证据

交互

1. 有没有部件多了、少了，或换了一种样子？是（筛选菜单重开后显示的选中项变了）
2. 有没有从一个界面进到另一个界面再回来？是（关掉素材库面板再打开）
3. 用户要连续操作几步才能看到改动结果？是（选筛选 → 关面板 → 再打开）

| 改前 | 改后 |
|---|---|
| ![改前：重开后回到「全部」](https://example.com/before.png) | ![改后：重开后仍是「只看图片」](https://example.com/after.png) |

截图说明：按 `docs/design/filter-menu.md`「状态保留」一节改；在 Mac 版 Cindy 浅色模式截的；没覆盖 Windows 版和深色模式（样式没改，只有状态变化）。

Demo：https://pr-demos.workers.xd-sites.com/#/example-org/demo-app/pr-34

- 形态：菜单显示「全部」→ 第 1 页；菜单显示「只看图片」→ 第 2 页；列表只剩图片 → 第 2 页。
- 流程：从素材库按钮进入 → 选「只看图片」→ 关掉面板再打开，仍是「只看图片」；顶栏切到「存储里有坏值」后打开素材库，菜单回到「全部」。

## 验收对照

| 验收项 | 状态 | 证据 |
|---|---|---|
| SC1 选「只看图片」后关掉面板再打开，筛选菜单仍显示「只看图片」，列表只有图片。验证：unit（测试点：`FilterMenu` 挂载读取） | 通过 | `npm run test:unit -- FilterMenu` → 6 passed → CI https://github.com/example-org/demo-app/actions/runs/1001 |
| SC2 存的值不是已知筛选项（被手改或来自旧版本）时，菜单显示「全部」，控制台没有报错。验证：unit（测试点：`selectSavedFilter`） | 通过 | `npm run test:unit -- filter-store` → 4 passed → CI 同上 |
| SC3 在 Mac 版 Cindy 里重启应用后再打开素材库，筛选仍是上次的选择。验证：cindy-mac | 人工手测 | — |
| SC4 目标仓测试与 CI 全绿。验证：static | 通过 | CI https://github.com/example-org/demo-app/actions/runs/1001 全绿 |

**自动验证**：`npm run test:unit` → 212 passed，用时 9 秒。新测试防的是：撤掉 `FilterMenu.tsx` 里挂载时读取的那一行，SC1 的测试就失败；撤掉 `selectSavedFilter` 里的已知项校验，SC2 的测试就失败。
**人工实操**：在 M1 MAX 的浏览器开发版里走了「选只看图片 → 刷新页面 → 仍是只看图片」。

## 未执行的验证

- SC3 要在 Mac 版 Cindy 里重启应用，本地开发版测不到；由用户在 PR 合并并发版后人工手测（BUILD 验收总 issue 时提醒），预计发版当天。
- 两个窗口同时修改筛选时，重启后可能读到另一个窗口最后保存的值。

## 风险与回滚

- 涉及：老版本兼容。旧版本没有存过这个值，读到空值时按「全部」处理，有测试覆盖（SC2）。
- 回滚：revert 本 PR 即可；本地存的那一个值留着也不影响旧代码。
- 已知缺口：多个项目共用同一个记住的选择，按项目分别记在 #13 做。

## 范围对照

- 本 PR 改了：`src/assets/FilterMenu.tsx`：挂载时读上次的选择，切换时写入；`src/assets/filter-store.ts`：新增读写函数；`tests/assets/*.test.ts*`：新增 10 个用例（都在 issue「范围」内）
- 超出 issue 范围：无
- 明确不包含：不按项目分别记（属于 #13）；不改筛选项本身的种类和顺序。
- 依赖：无。
- 老版本兼容：不影响，读不到值时回到「全部」。

## 定下的决定

- issue「待定问题」里定的：刷新页面后也记住选择，和重启应用一样处理（2026-11-29 用户定，已写回 issue）。
- 写代码时自己定的：读到未知的筛选值时回到「全部」，避免旧数据让列表一直显示为空。

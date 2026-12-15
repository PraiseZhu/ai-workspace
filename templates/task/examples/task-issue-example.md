> 子 issue · 总 issue example-org/demo-app#10 · 并行组 A · 执行类型 界面 · 对应 1 个 PR（PR 指向 main）

## 目标

素材库的筛选菜单每次打开都回到「全部」。用户每天要反复重选「只看图片」，一天十几次。

这个 PR 合入后，筛选菜单记住用户上次的选择：关掉面板、刷新页面、重启应用后再打开，还是上次选的那一项。

## 原因

总 issue 的「常用操作少点一次」第一步；后面「按项目分别记住筛选」（#13）要复用这里写的存取函数。

现场证据：`src/assets/FilterMenu.tsx:42` 每次挂载都把 `selected` 设成 `'all'`，没有读任何存储；用户反馈截图见总 issue #10 第 2 条评论。

## 范围（可改）

- `src/assets/FilterMenu.tsx`：挂载时读上次的选择，切换时写入
- `src/assets/filter-store.ts`：新增读写函数 `selectSavedFilter` / `saveFilter`，存在本地设置里
- `tests/assets/filter-store.test.ts`：相关测试
- `tests/assets/FilterMenu.test.tsx`：相关测试

## 不做

- 不按项目分别记（属于 #13）。
- 不改筛选项本身的种类和顺序。

## 依赖

无，随时可开工。

## 界面与交互预期

交互

三问：1. 有没有部件多了、少了，或换了一种样子？是（筛选菜单重开后显示的选中项变了）2. 有没有从一个界面进到另一个界面再回来？是（关掉素材库面板再打开）3. 用户要连续操作几步才能看到改动结果？是（选筛选 → 关面板 → 再打开）

- 形态清单：
  - 筛选菜单：显示「全部」（首次打开、存的值读不出来）
  - 筛选菜单：显示「只看图片」（上次选过）
  - 素材列表：只剩图片
- 流程清单：
  - 打开素材库 → 点筛选菜单 → 选「只看图片」→ 菜单收起、列表只剩图片 → 关掉面板再打开 → 菜单仍显示「只看图片」
  - 存的值是坏值时打开素材库 → 菜单显示「全部」，不报错

## 界面稿

当前版本：v2 · https://pr-demos.workers.xd-sites.com/#/example-org/demo-app/issue-11/v2
请确认：
- 重开素材库后，筛选菜单显示上次选的「只看图片」，列表只剩图片
- 存的值读不出来时，菜单回到「全部」，不弹错误提示
历史版本：v1 https://pr-demos.workers.xd-sites.com/#/example-org/demo-app/issue-11/v1（第一版只演了正常记住，没有坏值那一页）

## 验收标准

- [ ] SC1 选「只看图片」后关掉面板再打开，筛选菜单仍显示「只看图片」，列表只有图片。验证：unit（测试点：`FilterMenu` 挂载读取）
- [ ] SC2 存的值不是已知筛选项（被手改或来自旧版本）时，菜单显示「全部」，控制台没有报错。验证：unit（测试点：`selectSavedFilter`）
- [ ] SC3 在 Mac 版 Cindy 里重启应用后再打开素材库，筛选仍是上次的选择。验证：cindy-mac，证据：自动（m3max 上 `praise-handtest` 手测 Worker 的操作记录与筛选菜单文字截图）
- [ ] SC4 目标仓测试与 CI 全绿。验证：static

## 参考

- `docs/design/filter-menu.md` 「状态保留」一节：哪些界面状态要跨会话保留。

## 待定问题

- 刷新页面后要不要也记住？已定 2026-11-29：要，和重启应用一样处理。
- 界面稿用哪一版？已定 2026-11-30：确认界面稿 v2（https://github.com/example-org/demo-app/issues/11#issuecomment-1000001）。

# 个人视频仓

只在私有仓使用。每台机器首次检出后，先核对远端可见性和钩子内容。没有现成钩子时运行 `git config --local core.hooksPath .githooks`。已有提交检查时，在原检查之前调用 `sh .githooks/pre-commit || exit 1`，保留原检查。

- `films/<代号>/` 放定稿、分镜、签批和订单账本。沿用单片结构，媒体保留在原有子目录。
- `lab/` 是旧资料库的本机副本，排除 Git 元数据。不要修改来源。换机后先恢复媒体和资料库副本。
- `assets.json` 登记相对路径、文件名、字节数和 SHA-256。清单不能代替备份。媒体不提交 Git，获准的正片与成片用私有发布附件保存。
- `media.mjs` 和 `.githooks/pre-commit` 拦截强制添加的媒体和资料库文件。初始化工具生成的项目说明、版本记录和通用目录保留。

在仓库根目录把 VS 指向工作台 video-studio 的 scripts/vs.mjs，依次运行：

```sh
node "$VS" init --project . --codename "$CODE" --title "$TITLE"
node "$VS" assets check --project .
# 先调查缺失、变化和新增。只在确认更新后重建并审阅差异。
node "$VS" assets record --project .
git diff -- assets.json
# 提交、推送并开 PR 后，在本机干净检出上执行
node "$VS" pr-check --project . --repo "$REPO" --pr "$PR"
```

只采信当前提交的 video/local 成功状态。没有状态、检查失败或版本更新都要重新检查。

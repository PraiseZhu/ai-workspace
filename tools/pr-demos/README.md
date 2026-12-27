# 演示工具

程序仓只保存命令和合成测试。稿件、图片、历史版本和页面模板由调用方在受控目录提供。生成目录只用于预览，命令不会发布站点。

切换前记录程序提交、内容提交和模板版本。回退时先停写，核对切换后的新增版本并保留原件，再恢复原入口。不要用旧快照覆盖增量。

## 运行条件

使用 Node.js 22 或更高版本、Git 和已获授权的 GitHub CLI。程序从工作台检出的 `tools/pr-demos/bin/pr-demos.mjs` 运行，四个程序文件必须与当前提交一致。只读核对在线条目的命令也需要明确的来源。

- `PR_DEMOS_HOME` 指定独立内容仓主检出的真实绝对路径，不允许符号链接。使用专用检出，唯一远端为 origin。
- `PR_DEMOS_ORIGIN` 填入受控配置提供的完整来源，与 Git 实际拉取和推送地址逐字一致。支持 GitHub 私有仓的标准 HTTPS 或 SSH 地址。每次核对仓库名称和可见性。隔离演练可使用权限 0700、没有上游的本地独立裸仓绝对路径。
- `PR_DEMOS_SITE_URL` 填入站点根地址。仅本地裸仓测试可设 `PR_DEMOS_SKIP_ONLINE=1` 省略构建前的在线版本检查。check 始终获取站点条目和演示页面。
- `PR_DEMOS_CONFIRM_AUTHOR` 由受控配置提供确认人账号。关联已有界面稿时缺失即停止。仅采信该作者首行独立的「确认 vN」且版本存在的评论。可用 `PR_DEMOS_BY` 指定署名，默认不记录设备名称。

内容仓 main 必须已有非空的 entries、对应的 demos、site/template.html 和 site/assets。模板保留原数据占位符 `/*__PR_DEMOS_DATA__*/{}`。默认在内容仓已忽略的 `_tmp/pr-demos-site` 下输出。显式 `--out` 限当前目录内。允许无远端的本地调用仓或唯一读写来源经核实为 GitHub 私有仓的调用工作树。拒绝程序仓、嵌套仓和受跟踪路径，生成目录自带忽略文件。外部目录需为空或带原生成标记。仅使用自己控制的目录，不与其他写入程序共享输出。

## 命令

从调用方工作树执行，以下变量 DEMO_BIN 指向上述命令的绝对路径。原 add、build、check 参数及历史链接格式不变。

```sh
node "$DEMO_BIN" add --issue a/b#1 --demo _tmp/blue --note blue
node "$DEMO_BIN" add --repo a/b --pr 7 --demo _tmp/red --task 演示
node "$DEMO_BIN" build
node "$DEMO_BIN" check --issue a/b#1 --version 1
node "$DEMO_BIN" check a/b 7
```

add 只向指定的内容仓 main 保存，不发布、不切换生产。临时工作树从远端 main 取快照，不改主检出。并发保存先按检出加锁，跨检出遇到非快进时重新读取最新版本再编号。锁等待超时先确认持锁进程是否结束。推送结果不明时先查远端条目和图片，已经保存则只重跑 build。

## 核对与恢复

输出 version.json 中 toolSha 是程序仓提交，sha 是内容仓提交，templateSha 是该提交中 site 目录的 Git 树对象，含模板和资源。回退先保留新内容，核对三个标识和确认版本。用旧程序读取包含增量的内容版本，在独立目录重建，比较条目、历史链接与图片后再决定是否切换。不要把一次构建当作已发布。

运行 `node --test tools/pr-demos/tests/storage.test.mjs` 使用合成内容与回环站点。指定 `PR_DEMOS_LEGACY_BIN` 为原命令的绝对路径，可额外用原程序写入同一组样例，模板与资源读取重定向到合成目录。未指定时只验证独立重建。

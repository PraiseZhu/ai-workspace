# GitHub 身份分流

自动化脚本默认使用 GitHub App 安装令牌。令牌按 App 和 owner 缓存在 `~/.claude/state/approve-exec/`，目录权限为 `700`，令牌文件权限为 `600`。令牌只通过环境变量传给子进程，不写入输出或分流日志。

| 场景 | App | 拥有的权限 |
| --- | --- | --- |
| BUILD、lead、批准执行脚本和进展汇总 | PraiseBuild | actions/checks/contents/metadata/statuses 读，issues/pull_requests 写 |
| issue 读取与写入 | PraiseTriage | actions/checks/contents/metadata/statuses 读，issues/pull_requests 写 |
| PR 读取 | Praise Reviewer | actions/checks/contents/issues/metadata/pull_requests/statuses 读 |
| PR 写入和检查读取 | PraiseDEVIN | actions/checks/contents/metadata/statuses 读，issues/pull_requests 写 |
| Actions 读取与失败作业重跑 | Praise QA | checks/contents/metadata/statuses 读，actions/issues/pull_requests 写 |
| 本地审查结果和盯梢读取 | PraiseWatch | actions/checks/contents/metadata/statuses 读，issues/pull_requests 写 |
| 合并前核对 | Praise Merge | actions/checks/contents/metadata/statuses 读，issues/pull_requests 写 |
| 合并后清理 | PraiseSweepingMonk | contents/issues/metadata/pull_requests 读 |

目标 owner 或仓库未安装指定 App，或指定 App 缺少本次命令所需权限时，按 PraiseDEVIN、PraiseBuild、PraiseTriage 顺序选择可用 App。目标 owner 没有任何可用 App 时，使用个人登录并在 stderr 记录一行 `personal_fallback: <owner>`。App 已安装且权限足够但令牌签发失败会直接报错。

每个 App × owner 共用一份本地缓存文件；单次向密码箱取私钥时一并签出该 App 支持的只读和写入令牌（只读请求仍只拿到只读令牌，子集权限直接复用），确保每台机器每个 App × owner 每小时最多向密码箱取一次私钥。

以下动作必须保留个人身份，因为 GitHub 按调用者身份计算结果或这些动作需要真人授权。

- 创建 issue、创建 PR、转 Ready、批准、合并、PR review 和 `@codex` 等真人触发评论
- 合并证据状态写入、Projects v2、`mergeStateStatus`、`mergeable`、`viewer` 等调用者身份字段
- `api user`、认证、仓库创建或删除、fork、secret、variable 和管理接口

```sh
node skills/approve-exec/scripts/gh-route.mjs classify -- pr view 1 --repo PraiseZhu/project-skills
node skills/approve-exec/scripts/gh-route.mjs quota
```

分流日志位于 `~/.claude/state/gh-route/route-<日期>.jsonl`，每行只记录时间、App 或 personal、分类、原因、owner/repo 和主机名。`quota` 输出每个 App 与安装的 REST 和 GraphQL 用量，不输出令牌。

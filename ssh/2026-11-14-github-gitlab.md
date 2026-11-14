# SSH 配置变更记录

日期：2026-11-14

## GitHub

- Host github.com 使用本机 ~/.ssh/id_ed25519_github。
- 已启用 AddKeysToAgent yes 和 UseKeychain yes。
- 已用 ssh -T -o BatchMode=yes -o ConnectTimeout=15 git@github.com 验证认证成功；GitHub 返回不提供 shell access 是预期行为。

## GitLab

- 已从本机 ~/.ssh/config 移除 git.xindong.com 配置块。
- 本机 GitLab 私钥 ~/.ssh/id_ed25519_xindong 已删除。
- 对应公钥文件仍保留，未把任何密钥内容写入本仓库。

本记录只描述配置状态，不包含私钥、公钥正文、令牌或其他凭据。

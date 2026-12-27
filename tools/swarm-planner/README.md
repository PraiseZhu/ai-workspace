# 按交付预演分工

在仓库根目录执行 `node tools/swarm-planner/cli.mjs preview --input -`。只使用脱敏的合成输入。结果供原入口复核，不能当作授权、认领、派单或真实验收回执。

## 接入和停用

1. 原入口用 `assess(input, trustedFacts)` 取得当前归属和限制。先处理原负责人、撤回与未知回执，禁止用项目偏好补权限。
2. 调用 `compose(assessment, profile, capacity)` 预览阶段。在原入口重新核对资源、版本和授权后，方可按原有流程认领。会话请求沿用 `makeRequest`，回执不明只对账。
3. 接收方核对交付，原负责人另用 `assessCloseout` 核对本轮创建清单、实际去向和保护项。交付通过不能证明清场完成。
4. 停用时将 `profile.enabled` 设为 false。新任务返回原入口，在途任务按原归属继续，未知回执先对账。保留已交付成果和未清事项。

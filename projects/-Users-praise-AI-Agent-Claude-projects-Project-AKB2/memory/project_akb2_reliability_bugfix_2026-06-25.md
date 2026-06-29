---
name: project_akb2_reliability_bugfix_2026-06-25
description: "AKB2 可靠性修复批次 2026-06-25——核实外部 agent bug 清单(9条)后修真bug,其中2条清单措辞错/不成立;含 repair.py import 污染治本"
metadata: 
  node_type: memory
  type: project
  originSessionId: 8af4536f-a630-4287-b110-4669b1eea06b
---

2026-06-25 在 worktree `worktree-akb2-reliability-bugfix`(基线 main 615f5a1)修了一批外部 agent 给的 bug 清单。**教训:清单不能照单全收**——9 条里 7 条真、1 条方向错、1 条不成立。核实工作避免了盲改。

**改了什么(5 commit,全量 1385→1394 passed,+9 测试)**:
1. `scripts/run_with_deadline.py`:只捕 KeyboardInterrupt(SIGINT),launchd 停任务发 SIGTERM 无 handler → start_new_session 子进程组成孤儿。加 SIGTERM/SIGHUP handler 调 _terminate_group + sys.exit(128+signum)。**真杀测试坑**:deadline 必须设「今天且未到」才进轮询循环(_deadline_for 对非今天返 None → 走 subprocess.call 旁路不注册 handler)。
2. `collector.py`+`researcher.py` `_save_pending`:损坏 pending_research.json `except JSONDecodeError:pass`→existing=[]→truncate 全量覆盖丢历史。改成损坏(解析失败/非数组)先备份 .corrupt-<ts> 再继续。
3. `smoke_validator._assert_active_tree_unchanged`:逻辑对但 before/after 都 None 早退,无测试传过 → 补 before≠after 证伪测试。
4. 黄组补测试:runner 过期锁回收(runner.py:288, os.utime 改老锁 mtime)、grader 真实路径双挂(grader.py:388, route_llm 对两家抛错)、repair B 层主路径 degraded/suspended(repair.py:1712/1696,coverage 实测 MISSING→HIT 证明真走分支 B)。

**最有价值的治本(第9条根因)**:`test_runner_lifecycle.py` 全量跑 1 failed 单测过 = 测试污染。根因 `repair.py:34` 顶层 `from checks_structural import run_candidate_self_gate` 是**模块级 name-binding**;污染测试 `mock.patch("checks_structural.run_candidate_self_gate")` 期间**首次 import repair**,mock 被永久焊死进 repair 命名空间,patch 退出只还原 checks_structural 不还原 repair → 污染后续所有走真实 run_repair_loop 的测试。**治本**=repair.py 改 `import checks_structural` + 模块限定调用 `checks_structural.run_candidate_self_gate(...)`。其余 3 处(runner:620/smoke:434/distill:1887)是**函数内 lazy import 无持久泄漏**,不改。修后全量 lifecycle 26 passed。

**清单错的 2 条**:repair "第一条 fail-closed 没测"方向错(第一条 repair.py:1558 确定性路径已覆盖,真缺的是第二条 B 层主路径);calibration "缺 skip guard"不成立(已有 AKB2_RUN_INTEGRATION env 门 + @pytest.mark.integration deselect)。

**自捕获**:collector 损坏测试初版用 collector._pending_path() resolve 到真 staging,运行时往工作区写 .corrupt 残留污染 → 改 monkeypatch _pending_path 到 tmp_path。**写 video pending 测试必须隔离 _pending_path**。

环境/工具:tapsvc 网关配法见 [[project_akb2_loop1_calibration_2026-06-25]] 与 [[project_akb2_grader_tapsvc_env_conflict]];Explore agent 被 hook 强制 haiku,核实型任务改用 general-purpose(可推理)。

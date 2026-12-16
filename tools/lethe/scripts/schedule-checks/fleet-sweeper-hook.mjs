#!/usr/bin/env node
// 全设备总扫地僧 Cindy 定时任务前置检查（0 Token 零唤醒核心入口）：
//   - 在脚本层完成确定性采集、裁决与安全回收；
//   - 若无告警/报错/每日有变更早报（needsModelWake === false）→ 打印 CINDY_PRECHECK_OK 并 exit 2（0 Token 静默）；
//   - 仅当需要大模型做人话汇报或人工介入时 → 打印 CINDY_PRECHECK_OK 并 exit 0 唤醒唯一扫地僧伙伴。
import { runFleetSweeper } from '../fleet-sweeper.mjs';
import { toSweeperPath } from '../merged-cleanup.mjs';
import { pathToFileURL } from 'node:url';

export async function runFleetHook(opts = {}) {
  process.env.PATH = toSweeperPath({ path: process.env.PATH });
  const report = await runFleetSweeper({ mode: 'tick', ...opts });
  if (report.status === 'SKIPPED_LOCKED' || report.status === 'SKIPPED_RECENT') {
    return { exitCode: 2, marker: 'CINDY_PRECHECK_OK', report };
  }
  if (!report.needsModelWake) {
    return { exitCode: 2, marker: 'CINDY_PRECHECK_OK', report };
  }
  return { exitCode: 0, marker: 'CINDY_PRECHECK_OK', report };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runFleetHook()
    .then(({ exitCode, marker, report }) => {
      if (exitCode === 0 && report.wakeReasons?.length) {
        process.stderr.write(`需要全设备扫地僧汇报：${report.wakeReasons.join('；')}\n`);
      }
      process.stdout.write(`${marker}\n`);
      process.exit(exitCode);
    })
    .catch((err) => {
      process.stderr.write(`fleet-sweeper-hook 异常：${err.message || err}\n`);
      process.exit(1);
    });
}

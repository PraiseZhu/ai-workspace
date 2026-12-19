#!/usr/bin/env node
// 全设备总扫地僧 Cindy 定时任务前置检查（0 Token 零唤醒核心入口）：
//   - 在脚本层完成确定性采集、裁决与安全回收；
//   - 若无告警/报错/每日有变更早报（needsModelWake === false）→ 打印 CINDY_PRECHECK_OK 并 exit 2（0 Token 静默）；
//   - 仅当需要大模型做人话汇报或人工介入时 → 打印 CINDY_PRECHECK_OK 并 exit 0 唤醒唯一扫地僧伙伴。
//   - 同一轮还跑本机定时健康审计与失控会话看门狗（schedule-health-guard / session-runaway-guard，只读）：
//     出现新的连续失败、高档位/未配模型/绑定会话异常或失控会话时 exit 0，并在 stderr 附简短摘要；
//     同一告警在防重发窗口内不重复唤醒。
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
  return { exitCode: 0, marker: 'CINDY_PRECHECK_OK', report, summary: summarizeWake(report) };
}

/** 唤醒时附在 stderr 的简短摘要：唤醒原因一行，哪个护栏有新发现就再附它的一行摘要。 */
export function summarizeWake(report) {
  const lines = [];
  if (report.wakeReasons?.length) lines.push(`需要全设备扫地僧汇报：${report.wakeReasons.join('；')}`);
  const guards = report.automationGuards;
  const scheduleP0 = guards?.scheduleHealth?.newP0Findings ?? guards?.scheduleHealth?.newFindings;
  if (scheduleP0?.length) lines.push(guards.scheduleHealth.summaryText);
  if (guards?.sessionRunaway?.newAlerts?.length) lines.push(guards.sessionRunaway.summaryText);
  return lines;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runFleetHook()
    .then(({ exitCode, marker, report }) => {
      if (exitCode === 0) {
        for (const line of summarizeWake(report)) process.stderr.write(`${line}\n`);
      }
      process.stdout.write(`${marker}\n`);
      process.exit(exitCode);
    })
    .catch((err) => {
      process.stderr.write(`fleet-sweeper-hook 异常：${err.message || err}\n`);
      process.exit(1);
    });
}

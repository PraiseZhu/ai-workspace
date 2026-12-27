#!/usr/bin/env node
// PR demo 总站的唯一命令。用法见 README.md 或 `node bin/pr-demos.mjs help`。
import { parseArgs } from 'node:util';

import { fileURLToPath } from 'node:url';
import { UserError, verifySource, addCommand, buildCommand, checkCommand, checkIssueCommand } from '../src/store.mjs';

const SELF = fileURLToPath(import.meta.url);
const HELP = `用法：
  node "${SELF}" add --demo <目录> --task "<任务名>" [--tier style|interaction] [--pr <号>] [--repo <owner>/<repo>] [--draft] [--out <发布目录>]
      在 PR 的 worktree 里运行。自动识别 PR 提交到的仓库和 PR 号；还没开 PR 时存成草稿，开 PR 后再跑一次自动转正。
      fork 场景加 --repo；给了 --repo 却查不到 PR 会报错，不会悄悄存成草稿（要草稿就明确加 --draft）。
      --out 必须在当前工作目录之内。
      已登记过的条目可省略 --demo / --task（沿用上次的）。
      PR 关闭的 issue 在演示站有 issue 稿时，自动记下它和用户确认的版本，PR 页显示「对照确认稿」。
  node "${SELF}" add --issue <owner/repo#号> --demo <目录> --task "<任务名>" [--tier style|interaction] [--note "<这版改了什么>"] [--out <发布目录>]
      给 issue 存界面稿。每次存成新一版 v<N>，旧版本不动；和 --pr、--draft、--repo 不能同时用。--demo 每次都要给，--task 第二版起可省略。
  node "${SELF}" check <owner/repo> <PR号>
      读线上条目，确认这个 PR 的 demo 已上线，打印地址。
  node "${SELF}" check --issue <owner/repo#号> [--version <N>]
      确认这个 issue 稿（默认最新版，或指定版）已上线，打印地址。
  node "${SELF}" build [--out <发布目录>]
      只从 pr-demos 最新 main 重新生成整站发布目录（不登记新条目）。
  必须配置 PR_DEMOS_HOME 和 PR_DEMOS_SITE_URL，默认输出到存储根下 _tmp/pr-demos-site。`;

const publishSteps = (site) => {

  return `发布目录：${site.outDir}（pr-demos main @ ${site.sha.slice(0, 7)}，共 ${site.count} 条）
仅生成目录，未发布。发布前重新核对版本。`;
};

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { console.log(HELP); return 0; }
  verifySource();
  if (cmd === 'add') {
    const { values } = parseArgs({ args: rest, options: {
      demo: { type: 'string' }, task: { type: 'string' }, tier: { type: 'string' }, pr: { type: 'string' }, repo: { type: 'string' }, out: { type: 'string' }, draft: { type: 'boolean' },
      issue: { type: 'string' }, note: { type: 'string' },
    } });
    if (values.issue !== undefined) {
      if (values.pr !== undefined || values.draft) throw new UserError('--issue 和 --pr / --draft 不能同时用');
      const r = await addCommand(values);
      console.log(`已登记并推送：${r.owner}/${r.repo}#${r.issue} issue 稿 v${r.v}「${r.entry.task}」（${r.entry.tier}）`);
      console.log(publishSteps(r.site));
      console.log(`发布后核对：node "${SELF}" check --issue ${r.owner}/${r.repo}#${r.issue} --version ${r.v}`);
      console.log(`最新版地址：${r.latestUrl}`);
      console.log(`演示地址：${r.url}`);
      return 0;
    }
    if (values.pr && !/^\d+$/.test(values.pr)) throw new UserError(`--pr 要是数字，实际「${values.pr}」`);
    const r = await addCommand({ ...values, pr: values.pr ? Number(values.pr) : undefined });
    const label = r.pr ? `${r.owner}/${r.repo}#${r.pr}` : `${r.owner}/${r.repo} 草稿 ${r.id}`;
    console.log(`${r.changed ? '已登记并推送' : '内容没变，未提交'}：${label}「${r.entry.task}」（${r.entry.tier}）`);
    if (r.entry.redirectFrom?.length) console.log(`旧草稿地址会跳到这里：${r.entry.redirectFrom.join(', ')}`);
    console.log(publishSteps(r.site));
    console.log(`发布后核对：node "${SELF}" check ${r.owner}/${r.repo} ${r.pr ?? r.id}`);
    console.log(`演示地址：${r.url}`);
    return 0;
  }
  if (cmd === 'check') {
    if (rest[0]?.startsWith('--')) {
      const { values } = parseArgs({ args: rest, options: { issue: { type: 'string' }, version: { type: 'string' } } });
      if (!values.issue) throw new UserError('用法：check --issue <owner/repo#号> [--version <N>]');
      const r = await checkIssueCommand(values.issue, values.version);
      console.log(`已上线：${r.entry.owner}/${r.entry.repo}#${r.entry.issue} issue 稿 v${r.v}${r.v === r.entry.latest ? '（最新）' : `（最新 v${r.entry.latest}）`}「${r.entry.task}」`);
      console.log(`演示地址：${r.url}`);
      return 0;
    }
    if (rest.length !== 2) throw new UserError('用法：check <owner/repo> <PR号>');
    const r = await checkCommand(rest[0], rest[1]);
    console.log(`已上线：${r.entry.owner}/${r.entry.repo} ${r.entry.pr ? `#${r.entry.pr}` : '草稿'}「${r.entry.task}」`);
    console.log(`演示地址：${r.url}`);
    return 0;
  }
  if (cmd === 'build') {
    const { values } = parseArgs({ args: rest, options: { out: { type: 'string' } } });
    console.log(publishSteps(await buildCommand(values)));
    return 0;
  }
  throw new UserError(`不认识的命令「${cmd}」\n${HELP}`);
}

main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
  console.error(err instanceof UserError ? `pr-demos：${err.message}` : err.stack || String(err));
  process.exit(1);
});

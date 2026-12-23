import { isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { authorizationFromBody, VIDEO_START_NOTE } from '../../approve-exec/scripts/charter.mjs';
import { BUILD_DISPATCH_FOOTER } from '../../approve-exec/scripts/lib/build-dispatch-footer.mjs';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { ghRunner, readIssue } from '../../approve-exec/scripts/lib/github.mjs';
import { parseHeader, parseIssueRef, PlanError, splitSections } from '../../approve-exec/scripts/lib/issue.mjs';
import { MIVO_NEW_REPO } from '../../approve-exec/scripts/lib/reconcile-rules.mjs';
import { videoBatch, normalizeExecKind } from '../../approve-exec/scripts/lib/exec-kind.mjs';
import { formatRepoCardForDispatch, productSummary, readRepoCard } from '../../approve-exec/scripts/lib/repo-card.mjs';
import { leadSessionTitle, sessionTitle } from '../../approve-exec/scripts/lib/session-title.mjs';
import { BUILD_ACCEPTOR_REF, isBuildAcceptorRef, isKnownPublicRepo, isPublicRepo } from '../../approve-exec/scripts/lib/session-ref.mjs';

const SESSION_ADDRESS_RE = /^[a-f0-9]{64}::[\w-]+$/;
export function defaultCharter({ acceptor, repo, isPublic } = {}) {
  const isNewMivo = String(repo ?? '').toLowerCase() === MIVO_NEW_REPO;
  const redactAcceptor = isPublic === true || isKnownPublicRepo(repo);
  return {
    merge: { auto_request: true, bases: ['main'] },
    conflict: { same_file: 'serial' },
    prereview: isNewMivo ? 'off' : 'feature',
    early_start: true,
    max_parallel: 4,
    manual_test: '用户',
    acceptor_session: redactAcceptor ? BUILD_ACCEPTOR_REF : acceptor,
  };
}

function readSubIssues(client, repo, number) {
  const subs = client(['api', `repos/${repo}/issues/${number}/sub_issues?per_page=100`]);
  if (!Array.isArray(subs)) {
    throw new Error(`读 ${repo}#${number} 子 issue 列表返回的不是数组`);
  }
  if (subs.length === 100) {
    for (let page = 2; ; page++) {
      const more = client(['api', `repos/${repo}/issues/${number}/sub_issues?per_page=100&page=${page}`]);
      if (!Array.isArray(more)) throw new Error('子 issue 列表分页读取失败');
      subs.push(...more);
      if (more.length < 100) break;
    }
  }
  return subs;
}

export function startRequest({ root, device, opusDevice, opusUnavailable = false, acceptor, userWords, project, replaceLead, rootTitle, name, childCount, execKind = null, gh, isPublic, cardsDir, now = new Date() }) {
  const { repo, ref, number } = parseIssueRef(root);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('总 issue 号必须是正整数');
  if (device !== 'local' && !/^[a-f0-9]{64}$/.test(device ?? '')) {
    throw new Error('--device 必须是 64 位十六进制 deviceId 或 local');
  }
  if (!SESSION_ADDRESS_RE.test(acceptor ?? '') && !isBuildAcceptorRef(acceptor)) {
    throw new Error('--acceptor-session 必须是 <deviceId>::<会话 id> 或 local:build');
  }
  if (project !== undefined && (typeof project !== 'string' || !isAbsolute(project.trim()))) {
    throw new Error('--project 必须是目标仓对应 Cindy 项目的绝对路径');
  }
  if (replaceLead !== undefined && !SESSION_ADDRESS_RE.test(replaceLead ?? '')) {
    throw new Error('--replace-lead 必须是 <deviceId>::<旧 lead 会话 id>');
  }
  if (childCount !== undefined && (!Number.isInteger(childCount) || childCount < 0)) {
    throw new Error('childCount 必须是非负整数');
  }
  if (!userWords?.trim() || /[\r\n]/.test(userWords) || userWords.includes('-->')) {
    throw new Error('--user-words 必须是一行用户原话，且不含 HTML 注释结束符');
  }
  const timestamp = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(timestamp.getTime())) throw new Error('--now 必须是合法时间');
  let client = gh;
  const getClient = () => (client ??= ghRunner(null, { owner: repo.split('/')[0], timeout: () => 30_000 }));
  let issue;
  const loadIssue = () => (issue ??= readIssue(getClient(), repo, number));
  // 仅离线生成标题的调用不连接 GitHub。实际派发即使指定名称也要读取正文。
  const offline = !gh && rootTitle !== undefined;
  if (!offline) loadIssue();
  const issueTitle = rootTitle ?? issue?.title ?? '';
  let title = leadSessionTitle({ ref, number, title: issueTitle }, timestamp, { name });
  const isParentTitle = /^(?:\[总\]|【总】)/.test(String(issueTitle ?? ''));
  const nameWithoutTitle = name !== undefined && rootTitle === undefined && execKind == null;
  const subs = childCount === 0 || (rootTitle !== undefined && !gh && childCount === undefined) ? [] : readSubIssues(getClient(), repo, number);
  const resolvedChildCount = childCount ?? subs.length;
  const needsOpus = subs.some(child => {
    const sections = splitSections(child.body ?? '');
    try {
      return parseHeader(sections, repo).exec_kind !== '逻辑';
    } catch (error) {
      // 选主控时按混合处理。brief 仍会拒绝派发类型写错的子单。
      if (error instanceof PlanError && error.message.startsWith('执行类型 ')) return true;
      throw error;
    }
  });
  const standalone = !nameWithoutTitle
    && !isParentTitle && resolvedChildCount === 0;
  let normalizedKind = null;
  if (execKind != null) {
    try { normalizedKind = normalizeExecKind(execKind); }
    catch (error) { throw new Error(`--kind ${error.message.replace(/^执行类型 /, '')}`); }
  }
  const repoPublic = typeof isPublic === 'boolean' ? isPublic : isKnownPublicRepo(repo);
  const charter = defaultCharter({ acceptor, repo, isPublic: repoPublic });
  const authorization = authorizationFromBody(issue?.body ?? '');
  if (!authorization && splitSections(issue?.body ?? '').some(section => section.heading === '授权单'))
    throw new Error('授权单格式无效或重复');
  if (authorization) charter.authorization = authorization;
  if (standalone) charter.mode = 'direct';
  if (standalone) {
    title = sessionTitle({ ref, number, title: issueTitle }, timestamp, { name });
  }
  const video = videoBatch(issue?.body, subs.map(child => child.body), repo);
  if (normalizedKind && (normalizedKind === '视频') !== video) throw new Error('不能跨视频类型覆盖派单');
  if (video) {
    if (standalone || !isParentTitle) throw new Error('视频只接完整视频总单');
    if (repoPublic || isKnownPublicRepo(repo) ||
        (isPublic !== false && getClient()(['api', 'repos/' + repo])?.private !== true))
      throw new Error('视频只接已核实的私有仓');
  }
  const uiLead = !video && !standalone && needsOpus;
  const directOpus = uiLead && !opusUnavailable;
  if (directOpus && !/^[a-f0-9]{64}$/.test(opusDevice ?? '')) {
    throw new Error('界面或混合主控需要 --opus-device 指定 US-Google，额度不足或不可用时传 --opus-unavailable');
  }
  const selection = directOpus
    ? { agent_kind: 'claude-code', model: 'claude-opus-5-6', provider_device_id: opusDevice, effort: 'high' }
    : { model_group: video ? 'video-lead' : standalone
        ? (normalizedKind === '逻辑' ? 'praise-write-logic' : 'praise-write-ui')
        : 'praise-decide' };
  const pinAction = {
    ...(replaceLead !== undefined ? { unpin_previous_lead: replaceLead } : {}),
    pin_new_lead: true,
    verify_tool: 'get_task_digest',
    expect_pinned: true,
  };
  const standalonePinAction = {
    ...(replaceLead !== undefined ? { unpin_previous_lead: replaceLead } : {}),
    pin_new_lead: false,
    reason: '独立 issue 执行会话不置顶，后台归档按 BUILD 验收结论保留',
  };
  const card = standalone ? readRepoCard(repo, cardsDir) : null;
  let followupMessage = formatRepoCardForDispatch(card);
  if (card?.product_rules && project) {
    const summary = productSummary(card, project.trim(), loadIssue(), ref);
    if (summary) followupMessage += '\n\n' + summary;
  }
  return {
    // local = BUILD 本机新建：不带 device，本机新建带路由各版本都支持
    ...(device === 'local' ? {} : { device }),
    ...(project !== undefined ? { project_path: project.trim() } : {}),
    title,
    ...selection,
    message: [
      `批准执行 ${ref}`,
      `章程：${JSON.stringify(charter)}`,
      `用户原话：${userWords}`,
      ...(uiLead && opusUnavailable ? ['本单只派 GPT 写代码，每次 brief 须传 --gpt-only yes，确认 GPT 可用后传 --gpt-available yes。'] : []),
      ...(video ? [VIDEO_START_NOTE] : []),
      BUILD_DISPATCH_FOOTER,
    ].join('\n'),
    ...(followupMessage ? { followup_message: followupMessage } : {}),
    pin_action: standalone ? standalonePinAction : pinAction,
  };
}

if (isMain(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        device: { type: 'string' },
        'opus-device': { type: 'string' },
        'opus-unavailable': { type: 'boolean' },
        'acceptor-session': { type: 'string' },
        'user-words': { type: 'string' },
        project: { type: 'string' },
        'replace-lead': { type: 'string' },
        name: { type: 'string' },
        kind: { type: 'string' },
        'gh-fixture': { type: 'string' },
        now: { type: 'string' },
      },
    });
    if (positionals.length !== 1) throw new Error('需要一个总 issue 引用 owner/repo#号');
    const gh = values['gh-fixture'] ? ghRunner(values['gh-fixture']) : undefined;
    const { repo: cliRepo } = parseIssueRef(positionals[0]);
    const cliIsPublic = isKnownPublicRepo(cliRepo)
      ? true
      : (cliRepo.toLowerCase().startsWith('xindong/')
        ? false
        : isPublicRepo(cliRepo, gh ?? ghRunner(null, { owner: cliRepo.split('/')[0], timeout: () => 30_000 })));
    console.log(JSON.stringify(startRequest({
      root: positionals[0],
      device: values.device,
      opusDevice: values['opus-device'],
      opusUnavailable: values['opus-unavailable'],
      acceptor: values['acceptor-session'],
      userWords: values['user-words'],
      ...(values.project !== undefined ? { project: values.project } : {}),
      ...(values['replace-lead'] !== undefined ? { replaceLead: values['replace-lead'] } : {}),
      ...(values.name !== undefined ? { name: values.name } : {}),
      ...(values.kind !== undefined ? { execKind: values.kind } : {}),
      ...(gh ? { gh } : {}),
      isPublic: cliIsPublic || undefined,
      ...(values.now !== undefined ? { now: values.now } : {}),
    }), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}

import { replay758, rubric758 } from '../../approve-exec/scripts/lib/lead-pilot.mjs';
import { delivery, localKnowledge } from '../../approve-exec/scripts/lib/knowledge-delivery.mjs';
import { specialtySuffix } from '../../approve-exec/scripts/lib/specialty.mjs';
import { receiptHelp, controller, dispatchGroup } from '../../approve-exec/scripts/lib/lead-route.mjs';
import { isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { authorizationFromBody, VIDEO_START_NOTE } from '../../approve-exec/scripts/charter.mjs';
import { AGY_RULE_HINT, BUILD_DISPATCH_FOOTER } from '../../approve-exec/scripts/lib/build-dispatch-footer.mjs';
import { isMain } from '../../approve-exec/scripts/lib/common.mjs';
import { ghRunner, readIssue } from '../../approve-exec/scripts/lib/github.mjs';
import { CHOICE_HINT, hasChoiceScope, parseHeader, parseIssueRef, pullDeclaration, splitSections } from '../../approve-exec/scripts/lib/issue.mjs';
import { MIVO_NEW_REPO } from '../../approve-exec/scripts/lib/reconcile-rules.mjs';
import { videoBatch, normalizeExecKind } from '../../approve-exec/scripts/lib/exec-kind.mjs';
import { formatRepoCardForDispatch, productSummary, readRepoCard } from '../../approve-exec/scripts/lib/repo-card.mjs';
import { leadSessionTitle, sessionTitle } from '../../approve-exec/scripts/lib/session-title.mjs';
import {
  BUILD_ACCEPTOR_REF, directAcceptor, isBuildAcceptorRef, isKnownPublicRepo, isPublicRepo,
} from '../../approve-exec/scripts/lib/session-ref.mjs';

const SESSION_ADDRESS_RE = /^[a-f0-9]{64}::[\w-]+$/;

export function defaultCharter({ acceptor, repo, isPublic, childCount = 0 } = {}) {
  const isNewMivo = String(repo ?? '').toLowerCase() === MIVO_NEW_REPO;
  const redactAcceptor = isPublic === true || isKnownPublicRepo(repo);
  return {
    merge: { auto_request: true, bases: ['main'] },
    conflict: { same_file: 'serial' },
    prereview: isNewMivo ? 'off' : 'feature',
    early_start: true,
    max_parallel: Math.min(6, Math.max(4, childCount)),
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

export function startRequest({ knowledge, specialty, root, device, buildDigest, buildSession, failure, logicFailed = false, acceptor, userWords, project, replaceLead, rootTitle, name, childCount, execKind = null, gh, isPublic, cardsDir, now = new Date() }) {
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
  const standalone = !nameWithoutTitle
    && !isParentTitle && resolvedChildCount === 0;
  let normalizedKind = null;
  if (execKind != null) {
    try { normalizedKind = normalizeExecKind(execKind); }
    catch (error) { throw new Error(`--kind ${error.message.replace(/^执行类型 /, '')}`); }
  }
  if (standalone && issue?.body) {
    const declared = parseHeader(splitSections(issue.body), repo).exec_kind;
    if (declared && normalizedKind && declared !== normalizedKind)
      throw new Error('独立单执行类型与任务不符');
    normalizedKind ??= declared;
  }
  const repoPublic = typeof isPublic === 'boolean' ? isPublic : isKnownPublicRepo(repo);
  const charter = defaultCharter({ acceptor, repo, childCount: resolvedChildCount, isPublic: repoPublic });
  const authorization = authorizationFromBody(issue?.body ?? '');
  if (!authorization && splitSections(issue?.body ?? '').some(section => section.heading === '授权单'))
    throw new Error('授权单格式无效或重复');
  if (authorization) charter.authorization = authorization;
  if (standalone) {
    charter.mode = 'direct';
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
  // 离线标题和旧消息预览不派发。在线请求必须绑定发起派单的会话，不能拿验收人替代。
  let group = video ? 'video-lead' : 'praise-decide';
  if (logicFailed && (!standalone || normalizedKind !== '逻辑' || video))
    throw new Error('只有独立逻辑单派不出去时才可改派');
  if (!video && (buildSession !== undefined || buildDigest !== undefined || logicFailed || (!offline && !gh))) {
    const dispatcher = controller(buildDigest, buildSession, 'BUILD');
    if (standalone) directAcceptor(acceptor, buildSession);
    if (standalone) group = dispatchGroup(dispatcher, normalizedKind ?? '混合', { logicFailed, failure, item: ref });
  } else if (standalone) {
    group = normalizedKind === '逻辑' ? 'praise-write-logic' : 'praise-write-ui';
  }
  const selection = { model_group: group };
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
  const parentPrRepo = (() => {
    const line = String(issue?.body ?? '').trimStart().split(/\r?\n/, 1)[0];
    return /^>\s*.*?\bPR\s+都在\s+(\x60?)([\w.-]+\/[\w.-]+)\1(?=$|[\s，,。；;）)·])/i.exec(line)?.[2] ?? null;
  })();
  const cardRepo = standalone ? (pullDeclaration(issue?.body).pr_repo ?? repo) : parentPrRepo;
  const card = cardRepo ? readRepoCard(cardRepo, cardsDir) : null;
  let followupMessage = formatRepoCardForDispatch(card);
  const newDirect = standalone && !offline && !replaceLead && !logicFailed && !video;
  const fresh = newDirect && followupMessage;
  const packet = fresh ? delivery({ knowledge, repo, ref, role: 'executor',
    author: issue.user?.login, setting: specialty, body: issue.body }) : null;
  if (packet) followupMessage += '\n\n' + packet.text;
  else if (standalone && card?.product_rules && project) {
    const summary = productSummary(card, project.trim(), loadIssue(), ref);
    if (summary) followupMessage += '\n\n' + summary;
  }
  if (fresh && !packet) {
    followupMessage += specialtySuffix({ repo, ref, body: issue.body, cardsDir, setting: specialty });
  }
  if (authorization?.entries.length || authorization?.admin || authorization?.changeCI) {
    followupMessage = [followupMessage, '章程条目仅为请求范围。例外执行前须由受信宿主回读 ' + ref + ' 对应的本人原件及撤销状态，无法核验就暂停该项。'].filter(Boolean).join('\n');
  }
  // 首条消息的尾注之外只允许修复要求，普通说明走已有跟进字段。
  if (newDirect && knowledge?.newTask !== false && !userWords.includes(CHOICE_HINT)
      && !followupMessage?.includes(CHOICE_HINT) && hasChoiceScope(issue?.body)) {
    followupMessage = [followupMessage, CHOICE_HINT].filter(Boolean).join('\n');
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
      ...(video ? [VIDEO_START_NOTE] : []),
      AGY_RULE_HINT,
      BUILD_DISPATCH_FOOTER,
    ].join('\n'),
    ...(followupMessage ? { followup_message: followupMessage } : {}),
    pin_action: standalone ? standalonePinAction : pinAction,
  };
}

// 开工入口只提取回放材料，不承担切换或登记。
const main = isMain(import.meta.url);
if (main && process.argv.length === 3 && ['replay758', 'rubric758'].includes(process.argv[2])) {
  console.log(JSON.stringify(process.argv[2] === 'replay758' ? replay758() : rubric758()));
} else if (main) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        knowledge: { type: 'string' },
        device: { type: 'string' },
        'build-digest': { type: 'string' },
        'build-session': { type: 'string' },
        'logic-failure': { type: 'string' },
        'logic-failed': { type: 'boolean' },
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
      knowledge: localKnowledge(values.knowledge),
      specialty: process.env.APPROVE_EXEC_SPECIALTY,
      root: positionals[0],
      device: values.device,
      buildDigest: values['build-digest'],
      buildSession: values['build-session'] ?? null,
      failure: values['logic-failure'],
      logicFailed: values['logic-failed'],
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
    console.error(error.message, '\n' + receiptHelp('start'));
    process.exitCode = 2;
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, createTempEnv, writeFixturePreview } from './fixtures/helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { signGate } from './fixtures/accept/make-film.mjs';
import { run as runCast } from '../../film-cast/scripts/lib/flow.mjs';

const SYNTH_KIT = {
  id: 'synth-kit-v9',
  model: 'midjourney',
  version: '9',
  channels: ['mivo-9', 'mj-web-9'],
};

function makeStandingFixture(t, { kit = SYNTH_KIT, usedTasks = 57, bindViaCast = true, filmKit = null, delivery = false, requireG3 = false, recordStandingAuth = true } = {}) {
  const tmp = createTempEnv('vs-standing-');
  t.after(tmp.cleanup);
  const signing = createTestSigningEnv(tmp.root, tmp.env);
  const filmDir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });

  // 合成白名单：允许两张本片插画发往 mivo 与 mj-web；真人照片仍仅限 mivo
  const filmPath = join(filmDir, 'film.json');
  const film = JSON.parse(readFileSync(filmPath, 'utf8'));
  film.egress_allowlist = [
    { pattern: 'refs/photos/**', services: ['mivo'] },
    { pattern: 'characters/illustrations/**', services: ['mivo', 'mj-web'] },
    { pattern: 'characters/**', services: ['mivo'] },
    { pattern: 'edit/delivery*', services: ['google-drive'], requires_gate: 'g3' },
  ];
  if (requireG3) film.egress_allowlist[1].requires_gate = 'g3';
  if (delivery) {
    film.egress_allowlist.push({ pattern: 'delivery/**', services: ['google-drive'] });
    mkdirSync(join(filmDir, 'delivery'), { recursive: true });
    writeFileSync(join(filmDir, 'delivery/sample.png'), 'synthetic');
  }
  if (filmKit) film.style = { ...film.style, kit: filmKit };
  if (!bindViaCast && kit) {
    film.style = { ...film.style, kit };
  }
  writeFileSync(filmPath, `${JSON.stringify(film, null, 2)}\n`, 'utf8');

  // 合成素材文件
  mkdirSync(join(filmDir, 'characters', 'illustrations'), { recursive: true });
  mkdirSync(join(filmDir, 'refs', 'photos'), { recursive: true });
  writeFileSync(join(filmDir, 'characters', 'illustrations', 'sheet-a.png'), 'synthetic-illus-a');
  writeFileSync(join(filmDir, 'characters', 'illustrations', 'sheet-b.png'), 'synthetic-illus-b');
  writeFileSync(join(filmDir, 'characters', 'private-draft.png'), 'synthetic-mivo-only');
  writeFileSync(join(filmDir, 'refs', 'photos', 'portrait.jpg'), 'synthetic-photo');

  // 经由上游 #757 的 film-cast 流程绑定画风套装
  if (bindViaCast && kit) {
    mkdirSync(join(filmDir, 'cast'), { recursive: true });
    runCast(join(filmDir, 'cast', 'hero'), 'start', {
      kit,
      kind: '角色',
      directions: [
        { name: '纸', ref: 'a.png' },
        { name: '布', ref: 'b.png' },
        { name: '木', ref: 'c.png' },
      ],
      outfits: ['常服'],
      details: [],
    });
  }

  // 签批外传白名单
  signGate(signing, filmDir, 'egress', ['film.json']);

  // 开拍前出图已用 usedTasks 次（默认 57 / 60，余 3）
  mkdirSync(join(filmDir, 'v1'), { recursive: true });
  const receipts = Array.from({ length: usedTasks }, (_, i) =>
    JSON.stringify({ task_id: `syn-task-${i + 1}`, accepted: true, status: 'completed' }),
  );
  writeFileSync(join(filmDir, 'v1', 'receipts.jsonl'), receipts.length ? receipts.join('\n') + '\n' : '', 'utf8');

  const run = (args, env = signing.envVerify) => {
    const res = signing.runVs([...args, '--film', filmDir, '--json'], env);
    let data = null;
    try {
      data = JSON.parse(res.stdout);
    } catch {
      data = null;
    }
    return { status: res.status, data, stdout: res.stdout, stderr: res.stderr };
  };

  if (recordStandingAuth) {
    const addIntent = run([
      'intent', 'add', '--id', 'auth-1',
      '--quote', '本片在已签范围内由主控直接推进，不再逐单询问',
      '--message', 'syn-msg-1',
      '--at', '2026-12-26T00:00:00.000Z',
    ]);
    assert.equal(addIntent.status, 0, addIntent.stdout + addIntent.stderr);
    const rec = run(['standing', 'record', '--intent', 'auth-1', '--at', '2026-12-26T00:01:00.000Z']);
    assert.equal(rec.status, 0, rec.stdout + rec.stderr);
  }

  return { tmp, signing, filmDir, run };
}

test('SC1 在授权内放行：套装允许 mivo/mj-web、白名单含两张插画、开拍前额度余 3、有意图授权依据 → exit 0', (t) => {
  const { run } = makeStandingFixture(t);
  const assets = ['characters/illustrations/sheet-a.png', 'characters/illustrations/sheet-b.png'];

  // 空格分隔多素材
  const res = run(['standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.allowed, true);
  assert.equal(res.data.category, null);
  assert.deepEqual(res.data.assets, assets);
  assert.equal(res.data.budget.remaining, 3);
  assert.equal(res.data.kit.id, SYNTH_KIT.id);
  assert.equal(res.data.standing.intent_id, 'auth-1');

  // 逗号分隔与 mivo 通道同样放行
  const commaRes = run(['standing', 'check', '--channel', 'mivo', '--assets', assets.join(','), '--tasks', '3']);
  assert.equal(commaRes.status, 0, commaRes.stdout + commaRes.stderr);
  assert.equal(commaRes.data.ok, true);
});

test('SC2 六类授权外均退出 2 并给出对应原因类别', (t) => {
  const assets = ['characters/illustrations/sheet-a.png', 'characters/illustrations/sheet-b.png'];

  // 1. 新平台：套装外通道
  {
    const { run } = makeStandingFixture(t);
    const res = run(['standing', 'check', '--channel', 'external-other', '--assets', ...assets, '--tasks', '1']);
    assert.equal(res.status, 2, res.stdout + res.stderr);
    assert.equal(res.data.ok, false);
    assert.equal(res.data.category, '新平台');
  }
  {
    const { run } = makeStandingFixture(t, { kit: { ...SYNTH_KIT, channels: ['mivo-9'] } });
    const res = run(['standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1']);
    assert.equal(res.status, 2, res.stdout + res.stderr);
    assert.equal(res.data.category, '新平台');
  }

  // 2. 新外传素材：真人照片类发往 mj-web、白名单外插画、软链绕过均拒
  {
    const { run, filmDir } = makeStandingFixture(t);
    const photo = run(['standing', 'check', '--channel', 'mj-web', '--assets', 'refs/photos/portrait.jpg', '--tasks', '1']);
    assert.equal(photo.status, 2, photo.stdout + photo.stderr);
    assert.equal(photo.data.category, '新外传素材');

    const unlisted = run(['standing', 'check', '--channel', 'mj-web', '--assets', 'characters/private-draft.png', '--tasks', '1']);
    assert.equal(unlisted.status, 2, unlisted.stdout + unlisted.stderr);
    assert.equal(unlisted.data.category, '新外传素材');

    symlinkSync(
      join(filmDir, 'refs', 'photos', 'portrait.jpg'),
      join(filmDir, 'characters', 'illustrations', 'link-photo.png'),
    );
    const sym = run([
      'standing', 'check', '--channel', 'mj-web',
      '--assets', 'characters/illustrations/link-photo.png',
      '--tasks', '1',
    ]);
    assert.equal(sym.status, 2, sym.stdout + sym.stderr);
    assert.equal(sym.data.category, '新外传素材');
  }

  // 3. 超额：余 3 请求 --tasks 4 退出 2；验签加额后放行
  {
    const { run, signing, filmDir } = makeStandingFixture(t);
    const over = run(['standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '4']);
    assert.equal(over.status, 2, over.stdout + over.stderr);
    assert.equal(over.data.category, '超额');
    assert.equal(over.data.budget.remaining, 3);

    const req = run(['gate', 'request', '--gate', 'budget', '--file', writeFixturePreview(filmDir)]);
    assert.equal(req.status, 0, req.stdout + req.stderr);
    const signed = signing.runVs(
      ['gate', 'sign', '--request', req.data.request_path, '--decision', 'pass', '--words', '加 10 次', '--pre-tasks', '10', '--json'],
      signing.envSign,
    );
    assert.equal(signed.status, 0, signed.stdout + signed.stderr);

    const afterTopup = run(['standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '4']);
    assert.equal(afterTopup.status, 0, afterTopup.stdout + afterTopup.stderr);
    assert.equal(afterTopup.data.budget.remaining, 13);
  }

  // 4. 已暂停：记暂停退出 2，恢复后恢复退出 0
  {
    const { run } = makeStandingFixture(t);
    const paused = run(['pause', '--by', 'tester', '--quote', '先暂停制作']);
    assert.equal(paused.status, 0, paused.stdout + paused.stderr);

    const blocked = run(['standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1']);
    assert.equal(blocked.status, 2, blocked.stdout + blocked.stderr);
    assert.equal(blocked.data.category, '已暂停');

    const resumed = run(['resume', '--by', 'tester', '--quote', '继续制作']);
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
    const ok = run(['standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1']);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  }

  // 5. 已撤回：standing revoke 与意图答复「用户不要了」均退出 2 并归已撤回
  {
    const { run } = makeStandingFixture(t);
    const rev = run(['standing', 'revoke', '--by', 'tester', '--quote', '撤回按片授权', '--message', 'syn-msg-2']);
    assert.equal(rev.status, 0, rev.stdout + rev.stderr);
    const blocked = run(['standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1']);
    assert.equal(blocked.status, 2, blocked.stdout + blocked.stderr);
    assert.equal(blocked.data.category, '已撤回');
  }
  {
    const { run } = makeStandingFixture(t);
    const cancel = run([
      'intent', 'answer', '--id', 'auth-1', '--status', '用户不要了',
      '--quote', '取消免确认授权', '--message', 'syn-msg-3',
    ]);
    assert.equal(cancel.status, 0, cancel.stdout + cancel.stderr);
    const blocked = run(['standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1']);
    assert.equal(blocked.status, 2, blocked.stdout + blocked.stderr);
    assert.equal(blocked.data.category, '已撤回');
  }

  // 6. 缺依据：意图清单无授权条目 / 未登记 standing record 退出 2 并归缺依据
  {
    const { run } = makeStandingFixture(t, { recordStandingAuth: false });
    const missing = run(['standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1']);
    assert.equal(missing.status, 2, missing.stdout + missing.stderr);
    assert.equal(missing.data.category, '缺依据');
  }
});

test('防重红线：同一单状态未知时不放行重提，确认终态后恢复放行', (t) => {
  const { run, filmDir } = makeStandingFixture(t, { usedTasks: 10 });
  const assets = ['characters/illustrations/sheet-a.png'];
  const receiptsPath = join(filmDir, 'v1', 'receipts.jsonl');

  // 写入一条受理状态未知的回执
  writeFileSync(
    receiptsPath,
    readFileSync(receiptsPath, 'utf8') +
      JSON.stringify({ task_id: 'syn-uncertain-1', request_key: 'shot-01-v1', status: 'unknown' }) +
      '\n',
    'utf8',
  );

  // 同去重键与不传键均拦截
  const sameKey = run([
    'standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1',
    '--request-key', 'shot-01-v1',
  ]);
  assert.equal(sameKey.status, 2, sameKey.stdout + sameKey.stderr);
  assert.equal(sameKey.data.category, '状态未知');

  const noKey = run(['standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1']);
  assert.equal(noKey.status, 2, noKey.stdout + noKey.stderr);
  assert.equal(noKey.data.category, '状态未知');

  // 不相关的其他单据不互相阻塞
  const otherKey = run([
    'standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1',
    '--request-key', 'shot-02-v1',
  ]);
  assert.equal(otherKey.status, 0, otherKey.stdout + otherKey.stderr);

  // 查明原单明确未受理后恢复放行
  writeFileSync(
    receiptsPath,
    readFileSync(receiptsPath, 'utf8') +
      JSON.stringify({ task_id: 'syn-uncertain-1', accepted: false }) +
      '\n',
    'utf8',
  );
  const resolved = run([
    'standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1',
    '--request-key', 'shot-01-v1',
  ]);
  assert.equal(resolved.status, 0, resolved.stdout + resolved.stderr);
});

test('边界核对：未签白名单拒绝、篡改按片授权哈希链拒绝、非法参数退出 1、已签预算模式校验余量', (t) => {
  // 篡改 film.json 白名单（未重签 egress）→ 拒绝
  {
    const { run, filmDir } = makeStandingFixture(t);
    const filmPath = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(filmPath, 'utf8'));
    film.egress_allowlist.push({ pattern: 'characters/private-draft.png', services: ['mj-web'] });
    writeFileSync(filmPath, JSON.stringify(film, null, 2), 'utf8');
    const res = run(['standing', 'check', '--channel', 'mj-web', '--assets', 'characters/private-draft.png', '--tasks', '1']);
    assert.equal(res.status, 2, res.stdout + res.stderr);
    assert.equal(res.data.category, '新外传素材');
  }

  // 篡改 standing/ledger.jsonl → 缺依据退出 2
  {
    const { run, filmDir } = makeStandingFixture(t);
    const ledgerPath = join(filmDir, 'standing', 'ledger.jsonl');
    const row = JSON.parse(readFileSync(ledgerPath, 'utf8').trim());
    row.quote = '篡改后的授权原话';
    writeFileSync(ledgerPath, JSON.stringify(row) + '\n', 'utf8');
    const res = run(['standing', 'check', '--channel', 'mj-web', '--tasks', '1']);
    assert.equal(res.status, 2, res.stdout + res.stderr);
    assert.equal(res.data.category, '缺依据');
  }

  // 非法参数退出 1
  {
    const { run } = makeStandingFixture(t);
    for (const badArgs of [
      ['standing', 'check', '--tasks', '1'],
      ['standing', 'check', '--channel', 'mj-web', '--tasks', '0'],
      ['standing', 'check', '--channel', 'mj-web', '--tasks', '-2'],
      ['standing', 'check', '--channel', 'mj-web', '--tasks', '1.5'],
      ['standing', 'check', '--channel', 'mj-web', '--assets='],
    ]) {
      const res = run(badArgs);
      assert.equal(res.status, 1, `${badArgs.join(' ')} 应退出 1，实际 ${res.status}: ${res.stdout}${res.stderr}`);
    }
  }

  // 无 v<n> 目录且有已签预算时按已签预算校验余量
  {
    const tmp = createTempEnv('vs-standing-signed-budget-');
    t.after(tmp.cleanup);
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    const filmPath = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(filmPath, 'utf8'));
    film.style = { ...film.style, kit: SYNTH_KIT };
    writeFileSync(filmPath, `${JSON.stringify(film, null, 2)}\n`, 'utf8');
    grantSignedBudget(filmDir, signing, { gate: 'budget', images: 2 });

    const run = (args) => {
      const res = signing.runVs([...args, '--film', filmDir, '--json'], signing.envVerify);
      return { status: res.status, data: JSON.parse(res.stdout), stdout: res.stdout, stderr: res.stderr };
    };
    assert.equal(
      run(['intent', 'add', '--id', 'auth-b', '--quote', '授权按预算执行', '--message', 'm1']).status,
      0,
    );
    assert.equal(run(['standing', 'record', '--intent', 'auth-b']).status, 0);

    const ok = run(['standing', 'check', '--channel', 'mivo', '--tasks', '2']);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(ok.data.budget.mode, 'signed-budget');
    assert.equal(ok.data.budget.remaining, 2);

    const over = run(['standing', 'check', '--channel', 'mivo', '--tasks', '3']);
    assert.equal(over.status, 2, over.stdout + over.stderr);
    assert.equal(over.data.category, '超额');
  }
});

test('预审回归：撤回后禁复用旧意图、意图改口失效、外传首条命中优先、历史 v1 不覆盖已签预算、原生未闭合订单禁无键放行', (t) => {
  const assets = ['characters/illustrations/sheet-a.png', 'characters/illustrations/sheet-b.png'];

  // P1-1: standing revoke 后不能用撤回前同一条意图（或撤回前的旧意图）恢复授权；只有撤回后新登意图才可恢复
  {
    const { run } = makeStandingFixture(t);
    const oldIntent = run([
      'intent', 'add', '--id', 'auth-old-unused',
      '--quote', '撤回前的另一条旧意图',
      '--message', 'syn-msg-old',
      '--at', '2026-12-26T00:00:30.000Z',
    ]);
    assert.equal(oldIntent.status, 0, oldIntent.stdout + oldIntent.stderr);

    const rev = run([
      'standing', 'revoke', '--by', 'tester', '--quote', '暂停按片授权',
      '--message', 'syn-msg-rev', '--at', '2026-12-26T00:05:00.000Z',
    ]);
    assert.equal(rev.status, 0, rev.stdout + rev.stderr);

    const reuseSame = run(['standing', 'record', '--intent', 'auth-1', '--at', '2026-12-26T00:06:00.000Z']);
    assert.equal(reuseSame.status, 2, reuseSame.stdout + reuseSame.stderr);

    const reusePredating = run(['standing', 'record', '--intent', 'auth-old-unused', '--at', '2026-12-26T00:06:00.000Z']);
    assert.equal(reusePredating.status, 2, reusePredating.stdout + reusePredating.stderr);

    const stillBlocked = run(['standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1']);
    assert.equal(stillBlocked.status, 2, stillBlocked.stdout + stillBlocked.stderr);
    assert.equal(stillBlocked.data.category, '已撤回');

    // 撤回后新取得的授权意图可重新登记并放行
    const fresh = run([
      'intent', 'add', '--id', 'auth-2',
      '--quote', '恢复按片授权，常规制作由主控核对后自主执行',
      '--message', 'syn-msg-new',
      '--at', '2026-12-26T00:10:00.000Z',
    ]);
    assert.equal(fresh.status, 0, fresh.stdout + fresh.stderr);
    const recFresh = run(['standing', 'record', '--intent', 'auth-2', '--at', '2026-12-26T00:11:00.000Z']);
    assert.equal(recFresh.status, 0, recFresh.stdout + recFresh.stderr);
    const recovered = run(['standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1']);
    assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
    assert.equal(recovered.data.standing.intent_id, 'auth-2');
  }

  // P1-2: intent answer「用户改了」使原按片授权失效，且禁止登记已改口意图
  {
    const { run } = makeStandingFixture(t);
    const changed = run([
      'intent', 'answer', '--id', 'auth-1', '--status', '用户改了',
      '--quote', '只允许网页，不再使用 Mivo', '--message', 'syn-msg-chg',
    ]);
    assert.equal(changed.status, 0, changed.stdout + changed.stderr);

    const blockedMivo = run(['standing', 'check', '--channel', 'mivo', '--assets', ...assets, '--tasks', '1']);
    assert.equal(blockedMivo.status, 2, blockedMivo.stdout + blockedMivo.stderr);
    assert.equal(blockedMivo.data.category, '已撤回');

    const reRecord = run(['standing', 'record', '--intent', 'auth-1']);
    assert.equal(reRecord.status, 2, reRecord.stdout + reRecord.stderr);
  }

  // P1-3: 外传白名单首条路径命中即裁决（与 film.mjs 一致），不得跳过更具体的限制规则落到后方宽规则
  {
    const tmp = createTempEnv('vs-standing-egress-first-');
    t.after(tmp.cleanup);
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    const filmPath = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(filmPath, 'utf8'));
    film.style = { ...film.style, kit: SYNTH_KIT };
    film.egress_allowlist = [
      { pattern: 'characters/restricted.png', services: ['google-drive'] },
      { pattern: 'characters/**', services: ['mivo', 'mj-web'] },
    ];
    writeFileSync(filmPath, `${JSON.stringify(film, null, 2)}\n`, 'utf8');
    mkdirSync(join(filmDir, 'characters'), { recursive: true });
    writeFileSync(join(filmDir, 'characters', 'restricted.png'), 'synthetic-restricted');
    writeFileSync(join(filmDir, 'characters', 'allowed.png'), 'synthetic-allowed');
    signGate(signing, filmDir, 'egress', ['film.json']);

    const run = (args) => {
      const res = signing.runVs([...args, '--film', filmDir, '--json'], signing.envVerify);
      return { status: res.status, data: JSON.parse(res.stdout), stdout: res.stdout, stderr: res.stderr };
    };
    assert.equal(run(['intent', 'add', '--id', 'auth-e', '--quote', '授权常规制作', '--message', 'm-e']).status, 0);
    assert.equal(run(['standing', 'record', '--intent', 'auth-e']).status, 0);

    const denied = run(['standing', 'check', '--channel', 'mivo', '--assets', 'characters/restricted.png', '--tasks', '1']);
    assert.equal(denied.status, 2, denied.stdout + denied.stderr);
    assert.equal(denied.data.category, '新外传素材');

    const allowed = run(['standing', 'check', '--channel', 'mivo', '--assets', 'characters/allowed.png', '--tasks', '1']);
    assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  }

  // P1-4: 已签生产预算（g1/budget）即使片子目录下存在历史/空 v1/ 目录，也不得退回 60 次开拍前额度
  {
    const tmp = createTempEnv('vs-standing-signed-v1-');
    t.after(tmp.cleanup);
    const signing = createTestSigningEnv(tmp.root, tmp.env);
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    const filmPath = join(filmDir, 'film.json');
    const film = JSON.parse(readFileSync(filmPath, 'utf8'));
    film.style = { ...film.style, kit: SYNTH_KIT };
    writeFileSync(filmPath, `${JSON.stringify(film, null, 2)}\n`, 'utf8');
    grantSignedBudget(filmDir, signing, { gate: 'g1', images: 2 });
    mkdirSync(join(filmDir, 'v1'), { recursive: true });

    const run = (args) => {
      const res = signing.runVs([...args, '--film', filmDir, '--json'], signing.envVerify);
      return { status: res.status, data: JSON.parse(res.stdout), stdout: res.stdout, stderr: res.stderr };
    };
    assert.equal(run(['intent', 'add', '--id', 'auth-g1', '--quote', '按已签预算执行', '--message', 'm-g1']).status, 0);
    assert.equal(run(['standing', 'record', '--intent', 'auth-g1']).status, 0);

    const over = run(['standing', 'check', '--channel', 'mivo', '--tasks', '3']);
    assert.equal(over.status, 2, over.stdout + over.stderr);
    assert.equal(over.data.category, '超额');
    assert.equal(over.data.budget.mode, 'signed-budget');
    assert.equal(over.data.budget.limit, 2);

    const within = run(['standing', 'check', '--channel', 'mivo', '--tasks', '2']);
    assert.equal(within.status, 0, within.stdout + within.stderr);
    assert.equal(within.data.budget.mode, 'signed-budget');
  }

  // P2-5: orders.jsonl 存在无 status 且未 collect/fail 的原生在途单时，省略 --request-key 与同键均返回 2 状态未知；不同键放行；闭合后恢复
  {
    const { run, filmDir } = makeStandingFixture(t, { usedTasks: 10 });
    const ordersPath = join(filmDir, 'orders.jsonl');
    const openOrder = {
      type: 'order',
      order_id: 'ord-open-1',
      dedupe_key: 'shot-09-key',
      shot: 'shot-09',
      step: 'gen',
      service: 'mivo',
      at: '2026-12-26T01:00:00.000Z',
    };
    writeFileSync(ordersPath, JSON.stringify(openOrder) + '\n', 'utf8');

    const noKey = run(['standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1']);
    assert.equal(noKey.status, 2, noKey.stdout + noKey.stderr);
    assert.equal(noKey.data.category, '状态未知');

    const sameKey = run([
      'standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1',
      '--request-key', 'shot-09-key',
    ]);
    assert.equal(sameKey.status, 2, sameKey.stdout + sameKey.stderr);
    assert.equal(sameKey.data.category, '状态未知');

    const diffKey = run([
      'standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1',
      '--request-key', 'shot-10-key',
    ]);
    assert.equal(diffKey.status, 0, diffKey.stdout + diffKey.stderr);

    writeFileSync(
      ordersPath,
      JSON.stringify(openOrder) + '\n' + JSON.stringify({ type: 'collect', order_id: 'ord-open-1', at: '2026-12-26T01:05:00.000Z' }) + '\n',
      'utf8',
    );
    const afterClose = run(['standing', 'check', '--channel', 'mj-web', '--assets', ...assets, '--tasks', '1']);
    assert.equal(afterClose.status, 0, afterClose.stdout + afterClose.stderr);
  }
});

for (const status of ['用户改了', '用户不要了']) {
  test(status + '后补记已做，不能恢复原授权或重新登记旧意图', t => {
    const { run } = makeStandingFixture(t);
    const answer = ['intent', 'answer', '--id', 'auth-1', '--status'];
    assert.equal(run([...answer, status, '--quote', '不再授权', '--message', 'stop']).status, 0);
    assert.equal(run([...answer, '已做', '--evidence', 'characters/illustrations/sheet-a.png']).status, 0);
    const result = run(['standing', 'check', '--channel', 'mivo', '--tasks', '1']);
    assert.equal(result.status, 2, result.stdout);
    assert.equal(run(['standing', 'record', '--intent', 'auth-1']).status, 2);
  });
}

test('g1 签零张不能退回开拍前额度', t => {
  const { run, filmDir, signing } = makeStandingFixture(t);
  grantSignedBudget(filmDir, signing, { gate: 'g1', images: 0, videos: 2, videoSec: 10 });
  const result = run(['standing', 'check', '--channel', 'mivo', '--tasks', '1']);
  assert.equal(result.status, 2, result.stdout);
  assert.equal(result.data.category, '超额');
  assert.equal(result.data.budget.limit, 0);
});

test('g3 只批准本机归档，即使签名覆盖素材也不准外传', t => {
  const { run, filmDir, signing } = makeStandingFixture(t, { requireG3: true });
  const asset = 'characters/illustrations/sheet-a.png';
  signGate(signing, filmDir, 'g3', [asset, writeFixturePreview(filmDir)], { archive: 'local' });
  const result = run(['standing', 'check', '--channel', 'mivo', '--assets', asset, '--tasks', '1']);
  assert.equal(result.status, 2, result.stdout);
  assert.equal(result.data.issues[0].code, 'LOCAL_ONLY');
});

const imageCheck = ['standing', 'check', '--channel', 'mivo', '--tasks', '1'];

for (const status of ['用户不要了', '用户改了']) {
  test('P1-1 已登记的 B ' + status + '，全片旧授权 A 不能复活', t => {
    const { run } = makeStandingFixture(t);
    const add = (id, minute, quote) => run(['intent', 'add', '--id', id, '--quote', quote,
      '--message', 'msg-' + id, '--at', '2026-12-26T00:0' + minute + ':00Z']);
    const record = id => run(['standing', 'record', '--intent', id]);
    assert.equal(add('B', 2, '本片允许自主出图').status, 0);
    assert.equal(record('B').status, 0);
    assert.equal(run(['intent', 'answer', '--id', 'B', '--status', status,
      '--quote', '取消全片自主出图', '--message', 'stop', '--at', '2026-12-26T00:03:00Z']).status, 0);
    assert.equal(run(imageCheck).status, 2);
    assert.equal(record('auth-1').status, 2);
    assert.equal(run(imageCheck).data.category, '已撤回');
    assert.equal(add('C', 4, '现在恢复本片自主出图').status, 0);
    assert.equal(record('C').status, 0);
    assert.equal(run(imageCheck).status, 0);
  });
}

test('P1-1 当前 A 也受另一条已登记授权 B 的后续撤回约束', t => {
  const { run } = makeStandingFixture(t);
  assert.equal(run(['intent', 'add', '--id', 'B', '--quote', '按片授权', '--message', 'B']).status, 0);
  assert.equal(run(['standing', 'record', '--intent', 'B']).status, 0);
  assert.equal(run(['standing', 'record', '--intent', 'auth-1']).status, 0);
  assert.equal(run(['intent', 'answer', '--id', 'B', '--status', '用户不要了',
    '--quote', '取消全片自主出图', '--message', 'stop']).status, 0);
  assert.equal(run(imageCheck).data.category, '已撤回');
});

test('P1-2 默认检查发现 film 与定角色组冲突，不能沿用较宽的 film 通道', t => {
  const { run } = makeStandingFixture(t, { filmKit: SYNTH_KIT, kit: { ...SYNTH_KIT, channels: ['mivo-9'] } });
  const check = ['standing', 'check', '--channel', 'mj-web'];
  assert.equal(run([...check, '--cast', 'cast/hero']).status, 2);
  assert.equal(run(check).data.issues[0]?.code, 'KIT_CONFLICT');
});

for (const [name, rows] of [
  ['P1-3 仅受理不解除结果未知', [{ status: 'unknown' }, { accepted: true }]],
  ['P2-4 queued', [{ status: 'queued' }]],
  ['P2-4 submitted', [{ status: 'submitted' }]],
  ['P2-4 未知状态', [{ status: 'unrecognized' }]],
  ['P2-5 未知回执只有任务号', [{ status: 'unknown', request_key: null }]],
]) {
  test(name + ' 时禁止重提，查明终态后放行', t => {
    const { run, filmDir } = makeStandingFixture(t, { usedTasks: 0 });
    const save = () => writeFileSync(join(filmDir, 'v1/receipts.jsonl'),
      rows.map(row => JSON.stringify({ task_id: 'task', request_key: 'key', ...row })).join('\n') + '\n');
    save();
    const check = [...imageCheck, '--request-key', 'key'];
    const blocked = run(check);
    assert.equal(blocked.status, 2, blocked.stdout);
    assert.equal(blocked.data.category, '状态未知');
    rows.push({ status: 'completed' });
    save();
    assert.equal(run(check).status, 0);
  });
}

test('P2-5 未闭合订单缺少去重键，任意请求键不能证明是另一单', t => {
  const { run, filmDir } = makeStandingFixture(t);
  writeFileSync(join(filmDir, 'orders.jsonl'), JSON.stringify({ type: 'order', order_id: 'legacy' }) + '\n');
  assert.equal(run([...imageCheck, '--request-key', 'other']).data.category, '状态未知');
});

test('P2-6 mivo-edit 只允许改图，不能授权 mivo 生成', t => {
  const { run } = makeStandingFixture(t, { kit: { ...SYNTH_KIT, channels: ['mj-web-9', 'mivo-edit'] } });
  assert.equal(run(['standing', 'check', '--channel', 'mivo-edit']).status, 0);
  assert.equal(run(imageCheck).data.category, '新平台');
});

test('P2-7 自报云盘通道不能放行，交付目录外传必须有 g3', t => {
  const { run } = makeStandingFixture(t, { bindViaCast: false, delivery: true,
    kit: { ...SYNTH_KIT, channels: ['google-drive'] } });
  const check = ['standing', 'check', '--channel', 'google-drive'];
  assert.equal(run(check).data.category, '新平台');
  const result = run([...check, '--assets', 'delivery/sample.png']);
  assert.equal(result.status, 2);
  assert.ok(result.data.issues.some(issue => issue.code === 'REQUIRED_GATE_UNVERIFIED' && issue.missing.includes('g3')));
});

for (const [status, message, quote] of [
  ['用户不要了', 'msg-B', '本片允许自主出图'],
  ['用户改了', 'msg-B', '换了原话'],
  ['撤回', 'msg-copy', '本片允许自主出图'],
]) {
  test('交叉复核：' + status + '后不能换编号复用消息或原话', t => {
    const { run } = makeStandingFixture(t);
    const add = (id, msg, words) => run(['intent', 'add', '--id', id, '--message', msg, '--quote', words]);
    const record = id => run(['standing', 'record', '--intent', id]);
    assert.equal(add('B', 'msg-B', '本片允许自主出图').status, 0);
    assert.equal(record('B').status, 0);
    const stop = status === '撤回' ? ['standing', 'revoke', '--by', 'tester']
      : ['intent', 'answer', '--id', 'B', '--status', status];
    assert.equal(run([...stop, '--message', 'stop', '--quote', '取消自主出图']).status, 0);
    assert.equal(add('Bcopy', message, quote).status, 0);
    assert.equal(record('Bcopy').status, 2);
    assert.equal(run(imageCheck).data.category, '已撤回');
    assert.equal(add('fresh', 'msg-fresh', '现重新授权本片出图').status, 0);
    assert.equal(record('fresh').status, 0);
    assert.equal(run(imageCheck).status, 0);
  });
}

test('交叉复核：补记撤回后，读取时拒绝此前已经登记的复制授权', t => {
  const { run } = makeStandingFixture(t);
  assert.equal(run(['intent', 'add', '--id', 'copy', '--message', 'syn-msg-1',
    '--quote', '复制旧消息', '--at', '2026-12-26T00:04:00Z']).status, 0);
  assert.equal(run(['standing', 'record', '--intent', 'copy']).status, 0);
  assert.equal(run(['intent', 'answer', '--id', 'auth-1', '--status', '用户不要了',
    '--message', 'stop', '--quote', '取消授权', '--at', '2026-12-26T00:03:00Z']).status, 0);
  assert.equal(run(imageCheck).data.category, '已撤回');
});

test('交叉复核：--cast 只能使用片级与组级共同允许的通道', t => {
  const { run } = makeStandingFixture(t, { filmKit: { ...SYNTH_KIT, channels: ['mivo-9'] } });
  const check = ['standing', 'check', '--channel', 'mj-web'];
  assert.equal(run(check).status, 2);
  const selected = ['--cast', 'cast/hero'];
  assert.equal(run([...check, ...selected]).status, 2);
  assert.equal(run([...imageCheck, ...selected]).status, 0);
});

test('交叉复核：无任务号的拒单不能清除同键下两笔未知任务', t => {
  const { run, filmDir } = makeStandingFixture(t, { usedTasks: 0 });
  const rows = ['a', 'b'].map(task_id => ({ task_id, accepted: true, status: 'unknown' }));
  const save = () => writeFileSync(join(filmDir, 'v1/receipts.jsonl'),
    rows.map(row => JSON.stringify({ request_key: 'shared', ...row })).join('\n') + '\n');
  const checkBoth = expected => {
    save();
    for (const args of [[], ['--request-key', 'shared']]) {
      const result = run([...imageCheck, ...args]);
      assert.equal(result.status, expected, result.stdout);
      if (expected === 2) assert.equal(result.data.category, '状态未知');
    }
  };
  checkBoth(2);
  rows.push({ accepted: false });
  checkBoth(2);
  rows.push({ task_id: 'a', accepted: false });
  checkBoth(2);
  rows.push({ task_id: 'b', status: 'completed' });
  checkBoth(0);
});

test('仅恢复开拍前只用开拍前余量，再暂停和完整恢复仍生效', t => {
  const { run, filmDir, signing } = makeStandingFixture(t);
  const check = n => run(['standing', 'check', '--channel', 'mj-web', '--tasks', String(n)]);
  const control = (action, ...args) => run([action, '--by', 'tester', '--quote', action, ...args]);
  assert.equal(control('pause').status, 0);
  assert.equal(control('resume', '--scope', 'preproduction').status, 0);
  const initial = check(1);
  assert.equal(initial.status, 0, initial.stdout);
  assert.equal(initial.data.budget.mode, 'pre');
  grantSignedBudget(filmDir, signing, { gate: 'g1', images: 10 });
  const allowed = check(3);
  assert.equal(allowed.status, 0, allowed.stdout);
  assert.equal(allowed.data.budget.mode, 'pre');
  assert.equal(allowed.data.budget.remaining, 3);
  const over = check(4);
  assert.equal(over.status, 2);
  assert.equal(over.data.issues[0].code, 'PRE_BUDGET_EXCEEDED');
  assert.equal(control('pause').status, 0);
  assert.equal(check(1).data.issues[0].code, 'FILM_PAUSED');
  assert.equal(control('resume', '--scope', 'preproduction').status, 0);
  assert.equal(control('resume').status, 0);
  assert.equal(check(4).data.budget.mode, 'signed-budget');
});

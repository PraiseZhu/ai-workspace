// #338：只在看得到画面时拍板、角色按路由派。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { FORBIDDEN_DISPATCH_FIELDS, VIDEO_ROLES } from '../scripts/lib/dispatch.mjs';
import { computeDue } from '../scripts/lib/reconcile-rules.mjs';
import { collectFilmSnapshot } from '../scripts/vs-reconcile.mjs';
import {
  FIXTURES_DIR,
  SKILL_ROOT,
  createTempEnv,
  makeSyntheticVideo,
  runVs,
  writeFixturePreview,
  writeSyntheticPng,
} from './fixtures/helpers.mjs';
import { makeAcceptReadyFilm, signGate } from './fixtures/accept/make-film.mjs';
import { createTestSigningEnv, grantSignedBudget } from './fixtures/approvals/signing-helpers.mjs';
import { writePng } from '../scripts/lib/qc-vision.mjs';
import { keyPath, perfectVision, readJson, setupVisionEnv, syntheticScene } from './fixtures/vision/make-vision.mjs';

const sha256 = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

function withFilm(prefix, fn) {
  const tmp = createTempEnv(prefix);
  try {
    const filmDir = join(tmp.root, 'film');
    cpSync(join(FIXTURES_DIR, 'film-sample'), filmDir, { recursive: true });
    const localValues = join(tmp.root, 'local-values.json');
    writeFileSync(localValues, JSON.stringify({ device_ids: { 'm4-pro': 'test-device-m4' } }));
    fn({ ...tmp, filmDir, env: { ...tmp.env, AI_WORKSPACE_LOCAL_VALUES: localValues } });
  } finally {
    tmp.cleanup();
  }
}

function json(res) {
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

function request(f, gate, extra = []) {
  const res = runVs(['gate', 'request', '--film', f.filmDir, '--gate', gate, ...extra, '--json'], f.env);
  return { res, out: json(res) };
}

// ---------------------------------------------------------------- SC1 发给用户的卡必须带画面
test('SC1 定画风、看样、交片、加预算四类请求不带图片或视频 → 退出码 2 NO_MEDIA，不写请求文件', () => {
  withFilm('vs-338-nomedia-', (f) => {
    // 改了扩展名的文本文件不算画面
    writeFileSync(join(f.filmDir, 'review-fake.png'), 'not really a png');
    writeFileSync(join(f.filmDir, 'review-fake.mp4'), 'not really a video');
    for (const gate of ['g0', 'g2', 'g3', 'budget']) {
      for (const extra of [[], ['--file', 'film.json'], ['--file', 'review-fake.png,review-fake.mp4']]) {
        const { res, out } = request(f, gate, extra);
        assert.equal(res.status, 2, `${gate} ${extra.join(' ')}: ${res.stdout}`);
        assert.equal(out.code, 'NO_MEDIA');
      }
      assert.ok(!existsSync(join(f.filmDir, 'approvals', 'requests', `${gate}-v1.json`)), `${gate} 不写请求`);
    }
  });
});

test('SC1 带了图片或视频 → 请求文件里有媒体引用和指纹（--file 与 --pack 都认）', () => {
  withFilm('vs-338-media-', (f) => {
    const img = writeFixturePreview(f.filmDir);
    mkdirSync(join(f.filmDir, 'edit'), { recursive: true });
    writeFileSync(join(f.filmDir, 'edit', 'sample.mp4'), makeSyntheticVideo('sample clip'));
    writeSyntheticPng(join(f.filmDir, 'review', 'g2-pack', 'contact-sheet.png'), 320, 180, 'sheet');

    const g0 = request(f, 'g0', ['--file', img]);
    assert.equal(g0.res.status, 0, g0.res.stdout + g0.res.stderr);
    const req0 = readJson(g0.out.request_path);
    assert.deepEqual(req0.media, [{ path: img, sha256: sha256(join(f.filmDir, img)), kind: 'image' }]);
    assert.equal(req0.needs_user, true);
    assert.equal(g0.out.media_count, 1);

    const g2 = request(f, 'g2', ['--pack', 'review/g2-pack', '--file', 'edit/sample.mp4,film.json']);
    assert.equal(g2.res.status, 0, g2.res.stdout + g2.res.stderr);
    const req2 = readJson(g2.out.request_path);
    assert.deepEqual(
      req2.media.map((m) => [m.path, m.kind]),
      [['edit/sample.mp4', 'video'], ['review/g2-pack/contact-sheet.png', 'image']],
    );
    for (const m of req2.media) assert.equal(m.sha256, sha256(join(f.filmDir, m.path)));
    assert.ok(!req2.media.some((m) => m.path === 'film.json'), '非媒体文件不算画面');

    for (const gate of ['g3', 'budget']) {
      const r = request(f, gate, ['--file', 'edit/sample.mp4']);
      assert.equal(r.res.status, 0, `${gate}: ${r.res.stdout}`);
      assert.equal(readJson(r.out.request_path).media[0].kind, 'video');
    }

    // gate status 读出媒体引用，并按磁盘现算是否还在
    const st = json(runVs(['gate', 'status', '--film', f.filmDir, '--gate', 'g2', '--json'], f.env));
    assert.equal(st.request.media.length, 2);
    assert.ok(st.request.media.every((m) => m.exists && !m.changed));
    assert.equal(st.request.needs_user, true);

    // 不发给用户的关卡（关卡 1、外传、改范围）不要求画面
    for (const gate of ['g1', 'egress', 'scope']) {
      const r = request(f, gate, ['--file', 'film.json']);
      assert.equal(r.res.status, 0, `${gate}: ${r.res.stdout}`);
      assert.deepEqual(readJson(r.out.request_path).media, []);
    }
  });
});

// ---------------------------------------------------------------- SC2 关卡 1 默认上限
test('SC2 关卡 1 在默认上限内 needs_user: false；任一项超上限 true 并写原因', () => {
  withFilm('vs-338-g1-', (f) => {
    // film-sample：2 镜、必做后期链 2 步 → 出图上限 2 × (2 + 2) = 8 张；样片额度 4 段 24 秒；默认模型 minimax-h3
    const within = request(f, 'g1', ['--images', '8', '--videos', '4', '--video-sec', '24', '--video-model', 'minimax-h3']);
    assert.equal(within.res.status, 0, within.res.stdout);
    assert.equal(within.out.needs_user, false);
    assert.deepEqual(within.out.needs_user_reasons, []);
    const reqWithin = readJson(within.out.request_path);
    assert.equal(reqWithin.needs_user, false);
    assert.deepEqual(
      { images: reqWithin.default_limits.images, videos: reqWithin.default_limits.videos, video_sec: reqWithin.default_limits.video_sec, video_model: reqWithin.default_limits.video_model },
      { images: 8, videos: 4, video_sec: 24, video_model: 'minimax-h3' },
    );

    const cases = [
      [['--images', '9'], /出图 9 张超过默认上限 8 张/],
      [['--images', '8', '--videos', '5'], /视频 5 段超过/],
      [['--images', '8', '--video-sec', '24.5'], /视频 24.5 秒超过/],
      [['--images', '8', '--video-model', 'seedance-2.5'], /视频模型 seedance-2.5 不是默认模型 minimax-h3/],
    ];
    for (const [extra, re] of cases) {
      const r = request(f, 'g1', extra);
      assert.equal(r.res.status, 0, r.res.stdout);
      assert.equal(r.out.needs_user, true, extra.join(' '));
      assert.equal(r.out.needs_user_reasons.length, 1);
      assert.match(r.out.needs_user_reasons[0], re);
      assert.equal(readJson(r.out.request_path).needs_user, true);
    }

    // 文本输出也带 needs_user 和原因
    const text = runVs(['gate', 'request', '--film', f.filmDir, '--gate', 'g1', '--images', '20'], f.env);
    assert.equal(text.status, 0);
    assert.match(text.stdout, /needs_user=true/);
    assert.match(text.stdout, /超上限：出图 20 张/);
  });
});

test('SC2 没有镜头契约时算不出上限 → needs_user: true', () => {
  withFilm('vs-338-g1-noshots-', (f) => {
    writeFileSync(join(f.filmDir, 'shots.json'), JSON.stringify({ schema: 1, shots: [] }));
    const r = request(f, 'g1', ['--images', '0']);
    assert.equal(r.res.status, 0, r.res.stdout);
    assert.equal(r.out.needs_user, true);
    assert.match(r.out.needs_user_reasons[0], /0 个镜头/);
  });
});

// ---------------------------------------------------------------- SC3 派工模板与登记
function deepKeys(obj, out = new Set()) {
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      out.add(k);
      deepKeys(v, out);
    }
  }
  return out;
}

test('SC3 vs.mjs dispatch 对 3 个岗位都输出 video-* 路由；模板里没有 effort、model、agent 和模型电脑', () => {
  withFilm('vs-338-dispatch-', (f) => {
    const roles = Object.keys(VIDEO_ROLES);
    assert.deepEqual(roles, ['lead', 'make', 'qc']);
    for (const role of roles) {
      const file = join(f.root, 'digests.json');
      writeFileSync(file, JSON.stringify({ make: { ok: true, session_id: 'maker', current_route: { model: 'gpt-6.3-astra', harness: 'codex' } } }));
      const res = runVs(['dispatch', role, '--film', f.filmDir, '--digests', file], f.env);
      assert.equal(res.status, 0, `${role}: ${res.stderr}`);
      const tpl = JSON.parse(res.stdout);
      assert.equal(tpl.model_group, `video-${role}`);
      const keys = deepKeys(tpl);
      for (const forbidden of FORBIDDEN_DISPATCH_FIELDS) {
        assert.ok(!keys.has(forbidden), `${role} 模板不能带 ${forbidden}`);
      }
      const call = tpl.send_to_session || tpl.create_worker;
      assert.equal(call.model_group, `video-${role}`);
      if (tpl.create_worker) assert.equal(tpl.create_worker.model_group, `video-${role}`);
      assert.match(tpl.record, new RegExp(`dispatch record --film <片子目录> --role ${role}`));
    }
    const director = JSON.parse(runVs(['dispatch', 'lead', '--film', f.filmDir], f.env).stdout);
    assert.equal(director.effort, undefined);
    assert.equal(director.send_to_session.effort, undefined);
    assert.equal(director.device, 'test-device-m4');
    assert.match(director.title, /^lead-synth-film丨\d{4}$/);
    assert.equal(director.project_path, f.filmDir);

    const unknown = runVs(['dispatch', 'praise-write-ui', '--film', f.filmDir], f.env);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /UNKNOWN_VIDEO_ROLE/);
  });
});

// get_session_runtime 的读回（真实结构：route_source 里有 managed_by 与 model_group）
// omit 里列的字段不出现在回执里（模拟写死模型时读回没有该字段）。
function runtimeReceipt({ modelGroup = 'video-make', managedBy = 'model-group', sessionId = 'sess-art-1', omit = [] } = {}) {
  const routeSource = { kind: 'device', provider_device_id: 'dev-provider', provider_device_name: 'Cloud' };
  if (!omit.includes('managed_by')) routeSource.managed_by = managedBy;
  if (!omit.includes('model_group')) routeSource.model_group = { id: modelGroup, name: modelGroup };
  return {
    ok: true,
    session_id: sessionId,
    phase: 'completed',
    effective: { harness: 'claude-code', model: 'claude-opus-5-5', provider_id: 'anthropic', provider_device_id: 'dev-provider', effort: 'high' },
    fallback_enabled: true,
    route_source: routeSource,
    workflow: { label: 'art-synth-film' },
  };
}

function record(f, role, receipt, extraEnv = {}) {
  const p = join(f.root, `receipt-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(p, JSON.stringify(receipt));
  const res = runVs(['dispatch', 'record', '--film', f.filmDir, '--role', role, '--receipt', p, '--json'], {
    ...f.env,
    ...extraEnv,
  });
  return { res, out: json(res) };
}

test('SC3 dispatch record：非 video-* 路由、和角色不符、managed_by 为空或不是 model-group → 退出码 2，不写 workers.jsonl', () => {
  withFilm('vs-338-record-reject-', (f) => {
    const workers = join(f.filmDir, 'workers.jsonl');
    const rejects = [
      ['make', runtimeReceipt({ modelGroup: 'praise-write-ui' }), 'ROUTE_MISMATCH'],
      ['make', runtimeReceipt({ modelGroup: 'video-qc' }), 'ROUTE_MISMATCH'],
      ['make', runtimeReceipt({ omit: ['model_group'] }), 'NO_MODEL_GROUP'],
      ['make', runtimeReceipt({ managedBy: '' }), 'MANAGED_BY_EMPTY'],
      ['make', runtimeReceipt({ managedBy: null }), 'MANAGED_BY_EMPTY'],
      ['make', runtimeReceipt({ omit: ['managed_by'] }), 'MANAGED_BY_EMPTY'],
      ['make', runtimeReceipt({ managedBy: 'manual' }), 'NOT_ROUTE_MANAGED'],
      // create_worker 的回执没有 managed_by：不能拿它登记，要用 get_session_runtime 读回
      ['qc', { ok: true, worker_id: 'w1', worker_session_id: 's1', model: 'claude-opus-5-5', model_group: 'video-qc' }, 'MANAGED_BY_EMPTY'],
      ['make', { ...runtimeReceipt(), session_id: undefined }, 'NO_SESSION_ID'],
    ];
    for (const [role, receipt, code] of rejects) {
      const { res, out } = record(f, role, receipt);
      assert.equal(res.status, 2, `${code}: ${res.stdout}`);
      assert.equal(out.code, code);
      assert.ok(!existsSync(workers), `${code} 不写登记`);
    }
  });
});

test('SC3 dispatch record：路由托管的 video-* 回执登记进 workers.jsonl', () => {
  withFilm('vs-338-record-ok-', (f) => {
    const { res, out } = record(f, 'make', runtimeReceipt());
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(out.record.model_group, 'video-make');
    assert.equal(out.record.managed_by, 'model-group');
    const lines = readFileSync(join(f.filmDir, 'workers.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].session_id, 'sess-art-1');
    assert.equal(lines[0].role, 'make');
    assert.equal(lines[0].film, 'synth-film');
    assert.match(lines[0].receipt_sha256, /^[0-9a-f]{64}$/);
  });
});

test('#406 SC4 dispatch record：ACP 回执缺 model_group 时从本机路由绑定只读读回；读回为空、错路由、已解绑或 managed_by 为空一律拒收', async () => {
  const { createRequire } = await import('node:module');
  withFilm('vs-406-sc4-', (f) => {
    const workers = join(f.filmDir, 'workers.jsonl');
    const cindyDir = join(f.root, 'cindy-data');
    const ownerDir = join(cindyDir, 'owners', 'owner-test');
    mkdirSync(ownerDir, { recursive: true });
    const bindingsFile = join(ownerDir, 'model-group-session-bindings.json');
    writeFileSync(
      bindingsFile,
      JSON.stringify({
        bindings: {
          'sess-acp-art': {
            selection: { type: 'route', id: 'video-make' },
            pickedKey: 'acp\u0000agy\u0000gemini-4-neon\u0000dev-pc',
            at: 2000,
          },
          'sess-acp-wrong': {
            selection: { type: 'route', id: 'praise-write-ui' },
            at: 2000,
          },
          'sess-acp-detached': {
            selection: { type: 'route', id: 'video-make' },
            at: 1000,
          },
          'sess-worker-backed': {
            selection: { type: 'route', id: 'video-make' },
            at: 3000,
          },
          'sess-bad-at': {
            selection: { type: 'route', id: 'video-make' },
            at: { toString: 'bad' },
          },
        },
        detached: {
          'sess-acp-detached': 1500,
        },
      }),
    );

    // 额外建一个只读测试 SQLite 库验证 worker_id → session_id 映射（含正常与错路由冲突两条）
    const dbFile = join(cindyDir, 'cindy-testacct.db');
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE orca_workers (id TEXT PRIMARY KEY, session_id TEXT NOT NULL)');
    db.prepare('INSERT INTO orca_workers (id, session_id) VALUES (?, ?)').run('w-acp-1', 'sess-worker-backed');
    db.prepare('INSERT INTO orca_workers (id, session_id) VALUES (?, ?)').run('w-acp-wrong', 'sess-acp-wrong');
    db.close();

    // P2-6 回归：显式设无关的 CINDY_DB_PATH，验证 VIDEO_STUDIO_CINDY_DATA_DIR 仍严格隔离不读外部库
    const envLocal = {
      VIDEO_STUDIO_CINDY_DATA_DIR: cindyDir,
      VIDEO_STUDIO_CINDY_BINDINGS_PATH: '',
      CINDY_DB_PATH: join(f.root, 'external-should-be-ignored.db'),
    };
    const acpReceipt = (sessionId, extra = {}) => ({
      ok: true,
      session_id: sessionId,
      baseline: { harness: 'acp', model: 'gemini-4-neon' },
      effective: { harness: 'acp', model: 'gemini-4-neon' },
      route_source: { kind: 'device', provider_device_id: 'dev-pc', managed_by: 'model-group' },
      ...extra,
    });

    // 1. 读回为 praise-write-ui → exit 2 ROUTE_MISMATCH，不写登记
    const rWrong = record(f, 'make', acpReceipt('sess-acp-wrong'), envLocal);
    assert.equal(rWrong.res.status, 2, rWrong.res.stdout);
    assert.equal(rWrong.out.code, 'ROUTE_MISMATCH');
    assert.ok(!existsSync(workers));

    // 2. 读回为空（不存在、已 detached、或绑定 at 为畸形对象）→ exit 2 NO_MODEL_GROUP，不抛出 TypeError，不写登记
    for (const sid of ['sess-not-found', 'sess-acp-detached', 'sess-bad-at']) {
      const rMissing = record(f, 'make', acpReceipt(sid), envLocal);
      assert.equal(rMissing.res.status, 2, `${sid}: ${rMissing.res.stdout}`);
      assert.equal(rMissing.out.code, 'NO_MODEL_GROUP');
      assert.ok(!existsSync(workers));
    }

    // 2b. P1-3 回归：worker_id 在库中指向错路由会话，而回执 session_id 另指较新的 video-make 会话 → 冲突拒收，不写登记
    const rConflict = record(
      f,
      'make',
      acpReceipt('sess-worker-backed', { worker_id: 'w-acp-wrong' }),
      envLocal,
    );
    assert.equal(rConflict.res.status, 2, rConflict.res.stdout);
    assert.equal(rConflict.out.code, 'NO_MODEL_GROUP');
    assert.ok(!existsSync(workers));

    // 3. 回执 managed_by 为空（哪怕本机绑定里有 video-make）→ 仍报 MANAGED_BY_EMPTY，exit 2，不写登记
    const rEmptyManaged = record(
      f,
      'make',
      acpReceipt('sess-acp-art', { route_source: { kind: 'device', managed_by: '' } }),
      envLocal,
    );
    assert.equal(rEmptyManaged.res.status, 2, rEmptyManaged.res.stdout);
    assert.equal(rEmptyManaged.out.code, 'MANAGED_BY_EMPTY');
    assert.ok(!existsSync(workers));

    // 4. 读回为 video-make → exit 0，workers.jsonl 多一行且路由为 video-make
    const rOk = record(f, 'make', acpReceipt('sess-acp-art'), envLocal);
    assert.equal(rOk.res.status, 0, rOk.res.stdout + rOk.res.stderr);
    assert.equal(rOk.out.record.model_group, 'video-make');
    assert.equal(rOk.out.record.model_group_source, 'local_bindings');
    assert.equal(rOk.out.record.session_id, 'sess-acp-art');

    // 5. 仅带 worker_id 时也能经只读 orca_workers → bindings 读回 video-make
    const rWorker = record(
      f,
      'make',
      {
        ok: true,
        worker_id: 'w-acp-1',
        route_source: { kind: 'device', managed_by: 'model-group' },
      },
      envLocal,
    );
    assert.equal(rWorker.res.status, 0, rWorker.res.stdout + rWorker.res.stderr);
    assert.equal(rWorker.out.record.model_group, 'video-make');
    assert.equal(rWorker.out.record.worker_id, 'w-acp-1');

    const lines = readFileSync(workers, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].model_group, 'video-make');
    assert.equal(lines[1].model_group, 'video-make');
  });
});

// ---------------------------------------------------------------- SC4 对账：没登记的会话叫醒导演
const OPTS = { at: '2026-12-18T12:00:00.000Z', directorDevice: 'dev-local', buildSession: 'sess-build' };

function snap(overrides = {}) {
  return {
    codename: 'unit',
    status: 'active',
    director_session: 'sess-director',
    shots: [],
    orders: [],
    workers: [],
    qc: [],
    approvals: { requests: [], decisions: [] },
    master: null,
    acceptance: { requests: [], results: [] },
    disk_free_gb: 500,
    ...overrides,
  };
}

test('SC4 owner 不在 workers.jsonl → worker_unregistered 叫醒导演；登记后不再报', () => {
  const film = snap({
    shots: [{ id: 'S01', owner: 'sess-a' }, { id: 'S02', owner: 'dev-x::sess-b' }],
    orders: [{ type: 'order', order_id: 'o1', shot: 'S03', step: 'render', owner: 'sess-c', created_at: '2026-12-18T11:59:00.000Z' }],
  });
  const due = computeDue({ films: [film] }, OPTS).due.filter((a) => a.rule === 'worker_unregistered');
  assert.deepEqual(due.map((a) => a.subject), ['dev-x::sess-b', 'sess-a', 'sess-c']);
  for (const a of due) {
    assert.equal(a.role, 'director');
    assert.equal(a.target, 'sess-director');
    assert.equal(a.target_device, 'dev-local');
    assert.equal(a.action, 'register_worker');
    assert.equal(a.upper_role, 'build');
  }
  assert.deepEqual(due.find((a) => a.subject === 'sess-c').details.orders, ['o1']);

  const registered = snap({
    ...film,
    workers: [{ session_id: 'sess-a' }, { session_id: 'sess-b' }, { worker_id: 'sess-c' }],
  });
  assert.deepEqual(computeDue({ films: [registered] }, OPTS).due.filter((a) => a.rule === 'worker_unregistered'), []);

  // #338 之前的旧快照没有 workers 字段：不查
  const old = snap({ ...film });
  delete old.workers;
  assert.deepEqual(computeDue({ films: [old] }, OPTS).due.filter((a) => a.rule === 'worker_unregistered'), []);
});

test('SC4 从片子目录读 workers.jsonl：dispatch record 登记过的会话不报，没登记的报', () => {
  withFilm('vs-338-reconcile-', (f) => {
    const shotsPath = join(f.filmDir, 'shots.json');
    const shots = JSON.parse(readFileSync(shotsPath, 'utf8'));
    const list = Array.isArray(shots) ? shots : shots.shots;
    list[0].owner = 'sess-art-1';
    list[1].owner = 'sess-unknown';
    writeFileSync(shotsPath, JSON.stringify(shots, null, 2));
    const film = JSON.parse(readFileSync(join(f.filmDir, 'film.json'), 'utf8'));
    writeFileSync(join(f.filmDir, 'film.json'), JSON.stringify({ ...film, status: 'active', director_session: 'sess-director' }, null, 2));
    assert.equal(record(f, 'make', runtimeReceipt()).res.status, 0);

    const s = collectFilmSnapshot(f.filmDir, { diskFreeGb: () => 500 });
    assert.deepEqual(s.workers.map((w) => w.session_id), ['sess-art-1']);
    const due = computeDue({ films: [s] }, OPTS).due.filter((a) => a.rule === 'worker_unregistered');
    assert.deepEqual(due.map((a) => a.subject), ['sess-unknown']);
  });
});

// ---------------------------------------------------------------- SC5 双人复核只对定稿版和样片
const VERIFIER = 'claude-opus-5-5';
const VERIFIER_B = 'gemini-4-neon';
const TRUSTED = {
  kind: 'vision',
  status: 'trusted',
  by_route: {
    'video-qc': { status: 'trusted', model_readback: VERIFIER },
    'video-qc-b': { status: 'trusted', model_readback: VERIFIER_B },
  },
};

function packAndRecord(stage, { trustAndProgram = false } = {}) {
  const e = setupVisionEnv('vs-338-stage-');
  const args = ['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'];
  if (stage) args.push('--stage', stage);
  const pack = runVs(args, e.env);
  assert.equal(pack.status, 0, pack.stderr || pack.stdout);
  const key = readJson(keyPath(e.libDir, 'synth-film', 'S06', 1));
  if (trustAndProgram) {
    const dir = join(e.filmDir, 'qc', 'S06', 'v1');
    writeFileSync(join(dir, 'program.json'), JSON.stringify({ schema: 1, shot: 'S06', attempt: 1, kind: 'keyframe', pass: true, auto_pass: true, defects: [], suspicious_frames: [] }));
    mkdirSync(join(e.libDir, 'data'), { recursive: true });
    writeFileSync(
      join(e.libDir, 'data', 'trust.json'),
      JSON.stringify({ schema: 1, suites: { hands: TRUSTED, grain: { kind: 'program', status: 'trusted' }, 'likeness-synth-series': TRUSTED } }),
    );
  }
  const visionPath = join(e.root, 'vision.json');
  writeFileSync(visionPath, JSON.stringify(perfectVision(key)));
  const rec = runVs(['qc', 'record', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--vision', visionPath, '--verifier-model', VERIFIER, '--route', 'video-qc', '--json'], e.env);
  assert.equal(rec.status, 0, rec.stdout);
  return { e, key, pack: JSON.parse(pack.stdout), report: readJson(join(e.filmDir, 'qc', 'S06', 'v1', 'report.json')) };
}

test('SC5 脸部特写候选版只需 video-qc：一路验完就出结论，不等 video-qc-b', () => {
  const { e, key, pack, report } = packAndRecord('candidate', { trustAndProgram: true });
  try {
    assert.equal(key.stage, 'candidate');
    assert.deepEqual(key.required_routes, ['video-qc']);
    assert.deepEqual(pack.required_routes, ['video-qc']);
    assert.equal(report.stage, 'candidate');
    assert.deepEqual(report.required_routes, ['video-qc']);
    assert.notEqual(report.result, 'pending');
    assert.equal(report.result, 'pass', JSON.stringify(report.needs_human_detail));
    assert.equal(report.final_review_required, true, '候选版过了也要标出：定稿时要双人复核');
  } finally {
    e.cleanup();
  }
});

test('SC5 定稿版、样片（以及不写阶段的默认）对脸部特写触发双人复核：只过 video-qc 是 pending', () => {
  for (const stage of ['final', 'sample', null]) {
    const { e, key, report } = packAndRecord(stage);
    try {
      assert.equal(key.stage, stage || 'final');
      assert.deepEqual(key.required_routes, ['video-qc', 'video-qc-b']);
      assert.equal(report.result, 'pending', String(stage));
      assert.deepEqual(report.awaiting_routes, ['video-qc-b']);
      assert.equal(report.final_review_required, undefined);
    } finally {
      e.cleanup();
    }
  }
  const e = setupVisionEnv('vs-338-stage-bad-');
  try {
    const bad = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--stage', 'draft', '--json'], e.env);
    assert.equal(bad.status, 1);
    assert.equal(JSON.parse(bad.stdout).code, 'INVALID_STAGE');
  } finally {
    e.cleanup();
  }
});

test('SC5 终验不认脸部特写的候选版结论：定稿版要双人复核过才算这一镜过', () => {
  const tmp = createTempEnv('vs-338-accept-candidate-');
  try {
    const f = makeAcceptReadyFilm(tmp.root, tmp.env, { signG3: false });
    const reportPath = join(f.filmDir, 'qc', 'S07', 'v1', 'report.json');
    const rep = JSON.parse(readFileSync(reportPath, 'utf8'));
    writeFileSync(reportPath, JSON.stringify({ ...rep, stage: 'candidate', required_routes: ['video-qc'], final_review_required: true }, null, 2));
    const files = f.runVs(['accept', 'files', '--film', f.filmDir, '--csv'], f.env).stdout.trim().split(',');
    signGate(f.signing, f.filmDir, 'g3', files);
    const res = f.runVs(['accept', '--film', f.filmDir, '--sessions-closed', '--json'], f.env);
    const data = JSON.parse(res.stdout);
    assert.equal(res.status, 2, res.stdout);
    const failed = data.items.filter((i) => i.status === 'fail');
    assert.ok(failed.some((i) => /候选版/.test(JSON.stringify(i))), JSON.stringify(failed));
  } finally {
    tmp.cleanup();
  }
});

test('SC5 脸部特写候选版关键帧不能绕过付费视频下单门禁（INPUT_NOT_PASSED），定稿双人复核后放行', () => {
  withFilm('vs-338-order-candidate-', (f) => {
    const signing = createTestSigningEnv(f.root, f.env);
    grantSignedBudget(f.filmDir, signing, { gate: 'g1', images: 40, videos: 10, videoSec: 50, videoModel: 'seedance-2.5' });
    grantSignedBudget(f.filmDir, signing, { gate: 'g2', images: 40, videos: 10, videoSec: 50, videoModel: 'seedance-2.5' });

    // 给 S06 建合规关键帧链（gen -> polish_sunburst -> upscale_4k）
    const kfGen = writeSyntheticPng(join(f.filmDir, 'shots', 'S06', 'v1', 'kf_gen.png'), 1920, 1080, 'gen');
    const kfPolish = writeSyntheticPng(join(f.filmDir, 'shots', 'S06', 'v1', 'kf_polish.png'), 1920, 1080, 'polish');
    const kfPath = writeSyntheticPng(join(f.filmDir, 'shots', 'S06', 'v1', 'kf_4k.png'), 3840, 2160, '4k');
    for (const [id, step, extra, files] of [
      ['kg1', 'gen', [], kfGen],
      ['kp1', 'polish_sunburst', ['--input', kfGen], kfPolish],
      ['ku1', 'upscale_4k', ['--input', kfPolish], kfPath],
    ]) {
      const r1 = signing.runVs(
        ['order', 'add', '--film', f.filmDir, '--order', id, '--shot', 'S06', '--step', step, '--maker-model', 'gpt-6.3-astra', ...extra],
        signing.envVerify,
      );
      assert.equal(r1.status, 0, r1.stdout || r1.stderr);
      const r2 = signing.runVs(['order', 'collect', '--film', f.filmDir, '--order', id, '--files', files], signing.envVerify);
      assert.equal(r2.status, 0, r2.stdout || r2.stderr);
    }
    const kfSha = sha256(kfPath);
    const cRes = signing.runVs(['contract', '--film', f.filmDir, '--shot', 'S06', '--json'], signing.envVerify);
    assert.equal(cRes.status, 0, cRes.stderr || cRes.stdout);
    const contractSha = JSON.parse(cRes.stdout).contract_sha256;

    const reportDir = join(f.filmDir, 'qc', 'S06', 'v1');
    mkdirSync(reportDir, { recursive: true });
    const baseReport = {
      schema: 1,
      shot: 'S06',
      attempt: 1,
      kind: 'keyframe',
      result: 'pass',
      valid: true,
      contract_sha256: contractSha,
      inputs: [{ sha256: kfSha, lineage: ['gen', 'polish_sunburst', 'upscale_4k'] }],
      defects: [],
      needs_human: [],
      recorded_at: '2026-12-18T10:00:00.000Z',
    };
    writeFileSync(
      join(reportDir, 'report.json'),
      JSON.stringify({ ...baseReport, stage: 'candidate', required_routes: ['video-qc'], final_review_required: true }, null, 2),
    );

    // 候选版单路验片 → 付费视频下单必须被 INPUT_NOT_PASSED（exit 3）拦截
    const blocked = signing.runVs(
      ['order', 'add', '--film', f.filmDir, '--order', 'ord-vid-s06-1', '--shot', 'S06', '--step', 'video', '--video-model', 'seedance-2.5', '--maker-model', 'gpt-6.3-astra', '--input', kfPath, '--duration', '5', '--json'],
      signing.envVerify,
    );
    assert.equal(blocked.status, 3, blocked.stdout + blocked.stderr);
    const blockedOut = JSON.parse(blocked.stdout);
    assert.equal(blockedOut.code, 'INPUT_NOT_PASSED');
    assert.equal(blockedOut.final_review_required, true);

    // 补定稿双人复核（无 final_review_required）→ 放行
    writeFileSync(
      join(reportDir, 'report.json'),
      JSON.stringify({ ...baseReport, stage: 'final', required_routes: ['video-qc', 'video-qc-b'] }, null, 2),
    );
    const allowed = signing.runVs(
      ['order', 'add', '--film', f.filmDir, '--order', 'ord-vid-s06-2', '--shot', 'S06', '--step', 'video', '--video-model', 'seedance-2.5', '--maker-model', 'gpt-6.3-astra', '--input', kfPath, '--duration', '5', '--json'],
      signing.envVerify,
    );
    assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
    assert.equal(JSON.parse(allowed.stdout).ok, true);
  });
});

test('SC5 脸部特写候选版视频不被对账与 status 判为已通过，且 g2 gate status 标为 candidate_pass', () => {
  withFilm('vs-338-candidate-downstream-', (f) => {
    // 把片子缩成单镜 S06（face_closeup），收集视频、写入 candidate 单路 pass 报告
    const filmDoc = JSON.parse(readFileSync(join(f.filmDir, 'film.json'), 'utf8'));
    writeFileSync(join(f.filmDir, 'film.json'), JSON.stringify({ ...filmDoc, status: 'active', director_session: 'sess-director' }, null, 2));
    const shotsDoc = JSON.parse(readFileSync(join(f.filmDir, 'shots.json'), 'utf8'));
    const s06 = shotsDoc.shots.find((s) => s.id === 'S06');
    s06.owner = 'sess-make-1';
    writeFileSync(join(f.filmDir, 'shots.json'), JSON.stringify({ ...shotsDoc, shots: [s06] }, null, 2));
    writeFileSync(
      join(f.filmDir, 'workers.jsonl'),
      `${JSON.stringify({ type: 'worker', role: 'make', model_group: 'video-make', managed_by: 'model-group', session_id: 'sess-make-1' })}\n`,
    );
    const clipPath = join(f.filmDir, 'shots', 'S06', 'clip-v1.mp4');
    mkdirSync(join(f.filmDir, 'shots', 'S06'), { recursive: true });
    writeFileSync(clipPath, makeSyntheticVideo('sample clip'));
    writeFileSync(
      join(f.filmDir, 'orders.jsonl'),
      `${JSON.stringify({
        type: 'collect',
        source: 'collect',
        order_id: 'ord-vid-1',
        shot: 'S06',
        step: 'video',
        owner: 'sess-make-1',
        outputs: ['shots/S06/clip-v1.mp4'],
        at: '2026-12-18T06:00:00.000Z',
        collected_at: '2026-12-18T06:00:00.000Z',
      })}\n`,
    );
    const reportDir = join(f.filmDir, 'qc', 'S06', 'v1');
    mkdirSync(reportDir, { recursive: true });
    const baseReport = {
      schema: 1,
      shot: 'S06',
      attempt: 1,
      kind: 'video',
      result: 'pass',
      valid: true,
      recorded_at: '2026-12-18T07:00:00.000Z',
    };
    writeFileSync(
      join(reportDir, 'report.json'),
      JSON.stringify({ ...baseReport, stage: 'candidate', required_routes: ['video-qc'], final_review_required: true }, null, 2),
    );

    // 1) vs-reconcile：透传 final_review_required，不判已过，不触发 assemble_due
    const filmSnap = collectFilmSnapshot(f.filmDir);
    assert.equal(filmSnap.qc[0].final_review_required, true);
    const dueCandidate = computeDue({ films: [filmSnap] }, OPTS).due;
    assert.equal(dueCandidate.some((r) => r.rule === 'assemble_due'), false, JSON.stringify(dueCandidate));

    // 2) vs.mjs status：不应报 passed，应为 pending_qc
    const statusCand = json(runVs(['status', '--film', f.filmDir, '--json'], f.env));
    assert.equal(statusCand.shots[0].stage, 'pending_qc');

    // 3) gate request --gate g2 + gate status --gate g2：样片 qc 应标为 candidate_pass
    const reqG2 = request(f, 'g2', ['--file', clipPath, '--samples', 'S06']);
    assert.equal(reqG2.res.status, 0, reqG2.res.stderr || reqG2.res.stdout);
    const g2Status = json(runVs(['gate', 'status', '--film', f.filmDir, '--gate', 'g2', '--json'], f.env));
    assert.equal(g2Status.request.samples[0].qc, 'candidate_pass');

    // 4) 补定稿双人复核（无 final_review_required）后：status 变 passed，reconcile 触发 assemble_due，g2 变 pass
    writeFileSync(
      join(reportDir, 'report.json'),
      JSON.stringify({ ...baseReport, stage: 'final', required_routes: ['video-qc', 'video-qc-b'] }, null, 2),
    );
    const snapFinal = collectFilmSnapshot(f.filmDir);
    assert.equal(snapFinal.qc[0].final_review_required, undefined);
    const dueFinal = computeDue({ films: [snapFinal] }, OPTS).due;
    assert.equal(dueFinal.some((r) => r.rule === 'assemble_due'), true, JSON.stringify(dueFinal));
    const statusFinal = json(runVs(['status', '--film', f.filmDir, '--json'], f.env));
    assert.equal(statusFinal.shots[0].stage, 'passed');
    const g2Final = json(runVs(['gate', 'status', '--film', f.filmDir, '--gate', 'g2', '--json'], f.env));
    assert.equal(g2Final.request.samples[0].qc, 'pass');
  });
});

// ---------------------------------------------------------------- 合并前独立审查 4 条回归
test('P1 回归：gate status 现算 needs_user，不透传未签名请求文件里的假值（shots 变少、篡改预算/模型/非法字段、用户关卡改 false）', () => {
  withFilm('vs-338-p1-needs-user-', (f) => {
    // 1) g1 初始在默认上限内（2 镜 × 5 = 10 张，取 8 张）→ status 现算 needs_user: false
    const reqG1 = request(f, 'g1', ['--images', '8', '--videos', '3', '--video-sec', '15', '--video-model', 'minimax-h3']);
    assert.equal(reqG1.res.status, 0, reqG1.res.stderr || reqG1.res.stdout);
    assert.equal(reqG1.out.needs_user, false);
    const stOk = json(runVs(['gate', 'status', '--film', f.filmDir, '--gate', 'g1', '--json'], f.env));
    assert.equal(stOk.request.needs_user, false);

    // 2) shots.json 变少（只剩 1 镜，上限降到 5 张），未重发请求 → gate status 现算必须变 needs_user: true
    const shotsPath = join(f.filmDir, 'shots.json');
    const origShots = readFileSync(shotsPath, 'utf8');
    const shotsDoc = JSON.parse(origShots);
    writeFileSync(shotsPath, JSON.stringify({ ...shotsDoc, shots: [shotsDoc.shots[0]] }, null, 2));
    const stShrunk = json(runVs(['gate', 'status', '--film', f.filmDir, '--gate', 'g1', '--json'], f.env));
    assert.equal(stShrunk.request.needs_user, true);
    assert.ok(stShrunk.request.needs_user_reasons.some((r) => /超过默认上限/.test(r)), JSON.stringify(stShrunk.request.needs_user_reasons));
    writeFileSync(shotsPath, origShots);

    // 3) 篡改 g1 请求文件（保持 needs_user: false）：超上限预算 / 非默认模型 / 非法字段 → 一律现算 true
    const reqPath = reqG1.out.request_path;
    const origReq = JSON.parse(readFileSync(reqPath, 'utf8'));
    for (const [label, patch] of [
      ['超上限预算', { budget: { images: 999, videos: 0, video_sec: 0 }, needs_user: false }],
      ['非默认视频模型', { video_model: 'seedance-2.5', needs_user: false }],
      ['非法 budget 类型', { budget: 'huge', needs_user: false }],
      ['不支持的 video_model', { video_model: 'evil-model', needs_user: false }],
    ]) {
      writeFileSync(reqPath, JSON.stringify({ ...origReq, ...patch }, null, 2));
      const st = json(runVs(['gate', 'status', '--film', f.filmDir, '--gate', 'g1', '--json'], f.env));
      assert.equal(st.request.needs_user, true, `${label}: ${JSON.stringify(st.request)}`);
      assert.ok(st.request.needs_user_reasons.length > 0, `${label}: 应写原因`);
    }

    // 4) 用户关卡（g0/g2/g3/budget）请求被改成 needs_user: false → gate status 仍恒报 true
    const img = writeFixturePreview(f.filmDir, 'review/p1-card.png');
    for (const gate of ['g0', 'g2', 'g3', 'budget']) {
      const r = request(f, gate, ['--file', img]);
      assert.equal(r.res.status, 0, r.res.stderr || r.res.stdout);
      const doc = JSON.parse(readFileSync(r.out.request_path, 'utf8'));
      writeFileSync(r.out.request_path, JSON.stringify({ ...doc, needs_user: false }, null, 2));
      const st = json(runVs(['gate', 'status', '--film', f.filmDir, '--gate', gate, '--json'], f.env));
      assert.equal(st.request.needs_user, true, `${gate} 不得透传 false`);
    }
  });
});

test('P1 回归：gate status 现算 request.media 三方一致，gate sign 拒绝用户关卡空媒体或 media 被篡改', () => {
  withFilm('vs-338-p1-media-guard-', (f) => {
    const signing = createTestSigningEnv(f.root, f.env);
    const img = writeFixturePreview(f.filmDir, 'review/p1-g2.png');
    const req = signing.runVs(['gate', 'request', '--film', f.filmDir, '--gate', 'g2', '--file', img, '--json'], signing.envVerify);
    assert.equal(req.status, 0, req.stderr || req.stdout);
    const reqOut = JSON.parse(req.stdout);
    const reqPath = reqOut.request_path;
    const origReq = JSON.parse(readFileSync(reqPath, 'utf8'));

    // 正常情况：exists=true, in_files=true, changed=false
    const stOk = json(signing.runVs(['gate', 'status', '--film', f.filmDir, '--gate', 'g2', '--json'], signing.envVerify));
    assert.equal(stOk.request.media[0].exists, true);
    assert.equal(stOk.request.media[0].in_files, true);
    assert.equal(stOk.request.media[0].changed, false);

    // 1) 改掉 media.sha256 → status 报 changed:true，sign 报 MEDIA_MISMATCH（exit 2）
    writeFileSync(
      reqPath,
      JSON.stringify({ ...origReq, media: [{ ...origReq.media[0], sha256: '0'.repeat(64) }] }, null, 2),
    );
    const stBadSha = json(signing.runVs(['gate', 'status', '--film', f.filmDir, '--gate', 'g2', '--json'], signing.envVerify));
    assert.equal(stBadSha.request.media[0].exists, true);
    assert.equal(stBadSha.request.media[0].changed, true);
    const signBadSha = signing.runVs(
      ['gate', 'sign', '--request', reqPath, '--decision', 'pass', '--words', '批准', '--json'],
      signing.envSign,
    );
    assert.equal(signBadSha.status, 2, signBadSha.stdout + signBadSha.stderr);
    assert.equal(JSON.parse(signBadSha.stdout).code, 'MEDIA_MISMATCH');

    // 2) media 指向不存在的文件 / 越界路径 / 未在 files 里的文件 → status 如实报 exists/in_files/changed
    const outsideImg = writeFixturePreview(f.filmDir, 'review/unlisted.png');
    assert.ok(existsSync(join(f.filmDir, outsideImg)));
    for (const [label, badPath, expectExists] of [
      ['不存在', 'review/missing.png', false],
      ['越界路径', '../escape.png', false],
      ['不在 files 清单', 'review/unlisted.png', true],
    ]) {
      writeFileSync(
        reqPath,
        JSON.stringify({ ...origReq, media: [{ ...origReq.media[0], path: badPath }] }, null, 2),
      );
      const st = json(signing.runVs(['gate', 'status', '--film', f.filmDir, '--gate', 'g2', '--json'], signing.envVerify));
      assert.equal(st.request.media[0].exists, expectExists, label);
      assert.equal(st.request.media[0].in_files, false, label);
      assert.equal(st.request.media[0].changed, true, label);
    }

    // 3) 把 g2 请求的 files 改为空 → gate sign 必须退出码 2 NO_MEDIA
    writeFileSync(reqPath, JSON.stringify({ ...origReq, files: [], media: [] }, null, 2));
    const signEmpty = signing.runVs(
      ['gate', 'sign', '--request', reqPath, '--decision', 'pass', '--words', '批准', '--json'],
      signing.envSign,
    );
    assert.equal(signEmpty.status, 2, signEmpty.stdout + signEmpty.stderr);
    assert.equal(JSON.parse(signEmpty.stdout).code, 'NO_MEDIA');

    // 4) 恢复原请求 → gate sign 正常通过
    writeFileSync(reqPath, JSON.stringify(origReq, null, 2));
    const signOk = signing.runVs(
      ['gate', 'sign', '--request', reqPath, '--decision', 'pass', '--words', '批准', '--json'],
      signing.envSign,
    );
    assert.equal(signOk.status, 0, signOk.stdout + signOk.stderr);
  });
});

test('P2 回归：accept 终验对候选版脸部特写（final_review_required）先于 needs_human 免检拦截，不能借免检绕过双人复核', () => {
  const tmp = createTempEnv('vs-338-p2-accept-waiver-');
  try {
    const f = makeAcceptReadyFilm(tmp.root, tmp.env, { signG3: false });
    const reportPath = join(f.filmDir, 'qc', 'S07', 'v1', 'report.json');
    const waiverPath = join(f.filmDir, 'qc', 'S07', 'v1', 'waiver.json');
    const origRep = JSON.parse(readFileSync(reportPath, 'utf8'));

    // 1) 候选版脸部特写落到 needs_human 且配了有效签名的 waiver.json → 终验仍必须拦下
    writeFileSync(
      reportPath,
      JSON.stringify(
        {
          ...origRep,
          result: 'needs_human',
          needs_human: ['program'],
          stage: 'candidate',
          required_routes: ['video-qc'],
          final_review_required: true,
        },
        null,
        2,
      ),
    );
    writeFileSync(
      waiverPath,
      JSON.stringify({ schema: 1, items: ['program'], words: '用户看过放大图免检', report_sha256: sha256(reportPath) }, null, 2),
    );
    const files1 = [...new Set([...f.runVs(['accept', 'files', '--film', f.filmDir, '--csv'], f.env).stdout.trim().split(','), 'qc/S07/v1/waiver.json'])];
    signGate(f.signing, f.filmDir, 'g3', files1);
    const blocked = f.runVs(['accept', '--film', f.filmDir, '--sessions-closed', '--json'], f.env);
    assert.equal(blocked.status, 2, blocked.stdout + blocked.stderr);
    const blockedFailed = JSON.parse(blocked.stdout).items.filter((i) => i.status === 'fail');
    assert.ok(blockedFailed.some((i) => /候选版/.test(JSON.stringify(i))), JSON.stringify(blockedFailed));

    // 2) 同一份免检换成定稿版（去掉 final_review_required）重签 g3 → shot_qc 免检通过（无 fail 项，证明拦下全靠 final_review_required 优先）
    writeFileSync(
      reportPath,
      JSON.stringify(
        {
          ...origRep,
          result: 'needs_human',
          needs_human: ['program'],
          stage: 'final',
          required_routes: ['video-qc', 'video-qc-b'],
        },
        null,
        2,
      ),
    );
    writeFileSync(
      waiverPath,
      JSON.stringify({ schema: 1, items: ['program'], words: '用户看过放大图免检', report_sha256: sha256(reportPath) }, null, 2),
    );
    const files2 = [...new Set([...f.runVs(['accept', 'files', '--film', f.filmDir, '--csv'], f.env).stdout.trim().split(','), 'qc/S07/v1/waiver.json'])];
    signGate(f.signing, f.filmDir, 'g3', files2);
    const passed = f.runVs(['accept', '--film', f.filmDir, '--sessions-closed', '--json'], f.env);
    const passedOut = JSON.parse(passed.stdout);
    assert.deepEqual(passedOut.failed, [], passed.stdout);
    const shotQc = passedOut.items.find((i) => i.key === 'shot_qc');
    assert.equal(shotQc.status, 'pass', JSON.stringify(shotQc));
    assert.deepEqual(shotQc.shots.find((s) => s.shot === 'S07').waived, ['program']);
  } finally {
    tmp.cleanup();
  }
});

test('P2 回归：metrics.user_touches 跳过 needs_user:false 与非用户关卡，加预算单列 budget_touches，兼容缺字段旧请求', () => {
  withFilm('vs-338-p2-metrics-touches-', (f) => {
    const reqDir = join(f.filmDir, 'approvals', 'requests');
    mkdirSync(reqDir, { recursive: true });
    // 正常三卡片子：g0/g2/g3（各 needs_user:true）+ BUILD 直签 g1（needs_user:false）+ egress/scope + 加预算 budget
    writeFileSync(join(reqDir, 'g0-v1.json'), JSON.stringify({ gate: 'g0', needs_user: true }));
    writeFileSync(join(reqDir, 'g1-v1.json'), JSON.stringify({ gate: 'g1', needs_user: false }));
    writeFileSync(join(reqDir, 'egress-v1.json'), JSON.stringify({ gate: 'egress' }));
    writeFileSync(join(reqDir, 'scope-v1.json'), JSON.stringify({ gate: 'scope' }));
    writeFileSync(join(reqDir, 'g2-v1.json'), JSON.stringify({ gate: 'g2', needs_user: true }));
    writeFileSync(join(reqDir, 'g3-v1.json'), JSON.stringify({ gate: 'g3', needs_user: true }));
    writeFileSync(join(reqDir, 'budget-v1.json'), JSON.stringify({ gate: 'budget', needs_user: true }));

    const m1 = json(runVs(['metrics', '--film', f.filmDir, '--json'], f.env));
    assert.equal(m1.user_touches, 3, JSON.stringify(m1.breakdown));
    assert.equal(m1.budget_touches, 1);
    assert.equal(m1.breakdown.gate_cards, 3);
    assert.equal(m1.breakdown.budget_cards, 1);
    assert.equal(m1.breakdown.skipped_requests, 3);

    // 超上限的 g1（needs_user:true）与缺 needs_user 的旧请求均按原口径计入 user_touches
    writeFileSync(join(reqDir, 'g1-v2.json'), JSON.stringify({ gate: 'g1', needs_user: true }));
    writeFileSync(join(reqDir, 'g0-v2.json'), JSON.stringify({ gate: 'g0' }));
    const m2 = json(runVs(['metrics', '--film', f.filmDir, '--json'], f.env));
    assert.equal(m2.user_touches, 5, JSON.stringify(m2.breakdown));
    assert.equal(m2.budget_touches, 1);
  });
});

test('#478 主控验收重读制作回执，变更后旧报告作废', () => {
  const { e } = packAndRecord('candidate', { trustAndProgram: true });
  try {
    const file = join(e.root, 'digests.json');
    const route = (session_id, harness, model) => ({ ok: true, session_id, current_route: { harness, model } });
    const digests = { make: route('a', 'codex', 'gpt-6.3-astra'), qc: route('b', 'acp', 'gemini-helium') };
    const call = (sub, ...args) => {
      writeFileSync(file, JSON.stringify(digests));
      const r = runVs(['qc', sub, '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--digests', file, '--json', ...args], e.env);
      assert.equal(r.status, 0, r.stderr + r.stdout);
      return JSON.parse(r.stdout);
    };
    const rec = call('record', '--vision', join(e.root, 'vision.json'), '--verifier-model', 'gemini-helium');
    assert.equal(rec.report.result, 'pending');
    digests.lead = route('c', 'acp', 'gemini-4-neon');
    const unchecked = call('report');
    assert.notEqual(unchecked.result, 'pass');
    assert.equal(unchecked.trust.hands, 'untrusted');
    digests.make = route('a', 'acp', 'gemini-4-neon');
    assert.equal(call('report').invalid_reason, 'NOT_INDEPENDENT');
  } finally { e.cleanup(); }
});

import { filmWatch } from '../scripts/lib/reconcile-rules.mjs';
import { hasProduction } from '../scripts/lib/approvals.mjs';

test('#478 对账只派一次主控，跳过新旧主控记录', () => {
  const workers = ['lead', 'director'].map(role => ({ role, managed_by: 'model-group', model_group: 'video-' + role, session_id: role }));
  const jobs = filmWatch({ status: 'active', director_session: 'primary', workers }, 'local', 'build');
  assert.deepEqual(jobs.map(j => j.route), ['video-lead']);
});

test('#478 未验签的开拍记录不能取消旧片双路验片', () => {
  const e = setupVisionEnv();
  try {
    const dir = join(e.filmDir, 'approvals');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'g0-v99.json'), JSON.stringify({ payload: { decision: 'pass', production: {} } }));
    assert.equal(hasProduction(e.filmDir, { env: e.env }), false);
    const r = runVs(['qc', 'pack', '--film', e.filmDir, '--shot', 'S06', '--attempt', '1', '--kind', 'keyframe', '--json'], e.env);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).required_routes, ['video-qc', 'video-qc-b']);
  } finally { e.cleanup(); }
});

test('#521 签完开拍定稿，Neon 制作只交 Muse 验片，由 Astra 复核', t => {
  const e = setupVisionEnv();
  t.after(e.cleanup);
  const signing = createTestSigningEnv(join(e.root, 'skills'), e.env);
  cpSync(new URL('../config/defects.json', import.meta.url), join(signing.sandboxRoot, 'config/defects.json'));
  for (const file of ['sync/video-routes.json', 'skills/approve-exec/scripts/lib/seat-check.mjs']) {
    cpSync(new URL('../../../' + file, import.meta.url), join(e.root, file));
  }
  const run = (...args) => signing.runVs([...args, '--film', e.filmDir, '--json'], signing.envVerify);
  const ok = r => { assert.equal(r.status, 0, r.stdout + r.stderr); return JSON.parse(r.stdout); };
  const film = join(e.filmDir, 'film.json');
  writeFileSync(film, JSON.stringify({ ...readJson(film), canary_version: 1 }));
  const orders = join(e.filmDir, 'orders.jsonl');
  const collected = readFileSync(orders);
  writeFileSync(orders, '');
  const pack = join(e.filmDir, 'review/pack');
  mkdirSync(pack, { recursive: true });
  writeSyntheticPng(join(pack, 'board.png'), 1920, 1080, 'board');
  writeFileSync(signing.localValuesPath, JSON.stringify({
    ...readJson(signing.localValuesPath), device_ids: { 'm4-pro': 'test-device-m4' },
  }));
  mkdirSync(join(e.filmDir, 'v2'));
  assert.deepEqual(ok(run('dispatch', 'lead')).allowed_readbacks, ['codex/gpt-6.3-astra']);
  const req = ok(run('gate', 'request', '--gate', 'g0', '--pack', pack, '--video-model', 'minimax-h3'));
  ok(signing.runVs(['gate', 'sign', '--request', req.request_path, '--decision', 'pass', '--words', '同意开拍', '--json'], signing.envSign));
  writeFileSync(orders, collected);
  const receipt = (session_id, harness, model) => ({ ok: true, session_id, current_route: { harness, model } });
  const file = join(e.root, 'digests.json');
  const digests = { make: receipt('a', 'acp', 'gemini-4-neon') };
  writeFileSync(file, JSON.stringify(digests));
  const maker = ok(run('dispatch', 'make'));
  assert.equal(maker.model_group, 'video-make');
  assert.deepEqual(maker.allowed_readbacks, ['acp/gemini-4-neon']);
  const tpl = ok(run('dispatch', 'qc', '--digests', file));
  assert.deepEqual(tpl.allowed_readbacks, ['pi/muse-ember-1.1']);
  assert.equal(tpl.create_worker.model_group, 'video-qc-b');
  const qc = (sub, ...args) => run('qc', sub, '--shot', 'S06', '--attempt', '1', ...args);
  const heroRefPath = join(e.filmDir, 'refs', 'hero-ref.png');
  writePng(heroRefPath, syntheticScene(17, { width: 64, height: 64 }));
  const filmJsonPath = join(e.filmDir, 'film.json');
  const filmObj = readJson(filmJsonPath);
  filmObj.characters[0].refs = [{ file: 'refs/hero-ref.png', sha256: sha256(heroRefPath) }];
  writeFileSync(filmJsonPath, JSON.stringify(filmObj));
  const manifestPath = join(e.libDir, 'data/exam-manifest.json');
  const manifest = readJson(manifestPath);
  const extraLikeItems = Array.from({ length: 8 }, (_, idx) => {
    const id = `like-drift-${idx + 3}`;
    const rel = `assets/exam/likeness-synth-series/${id}.png`;
    const abs = join(e.libDir, rel);
    writePng(abs, syntheticScene(120 + idx, { width: 64, height: 64 }));
    return {
      id,
      file: rel,
      sha256: sha256(abs),
      answer: { has_defect: true },
      source: { type: 'synthetic', character: 'hero' },
    };
  });
  manifest.suites['likeness-synth-series'] = {
    defect: 'character_drift',
    items: [
      ...manifest.suites.hands.items.map((it) => ({ ...it, source: { ...it.source, character: 'hero' } })),
      ...extraLikeItems,
    ],
  };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const trustPath = join(e.libDir, 'data/trust.json');
  writeFileSync(trustPath, JSON.stringify({ schema: 1, suites: { grain: { kind: 'program', status: 'trusted' } } }));
  for (const suite of ['hands', 'likeness-synth-series']) {
    const pack = ok(run('exam', 'pack', '--role', 'qc', '--suite', suite));
    const key = readJson(join(e.libDir, 'data/qc-keys/exam', suite, pack.pack_id + '.json'));
    const sheet = join(e.root, 'sheet.json');
    const type = suite === 'hands' ? 'hands_count' : '错主体';
    writeFileSync(sheet, JSON.stringify({ schema: 1, pack_id: key.pack_id, items: key.items.map(k => ({
      id: k.id, code: k.code, hands: [], defects: k.has_defect ? [{ type, note: '' }] : [], pass: !k.has_defect,
    })) }));
    const grade = model => run('exam', 'grade', '--suite', suite, '--vision', sheet,
      '--verifier-model', model, '--route', 'video-qc-b');
    assert.match(grade('gemini-helium').stdout, /INVALID_VIDEO_ROUTE/);
    const result = ok(grade('meta/muse-ember-1.1'));
    assert.equal(result.status, 'trusted');
    assert.equal(result.suite_status, 'untrusted', '旧片双路总成绩仍缺一席');
  }
  ok(qc('pack', '--kind', 'keyframe'));
  const vision = join(e.root, 'vision.json');
  writeFileSync(vision, JSON.stringify(perfectVision(readJson(keyPath(e.libDir, 'synth-film', 'S06', 1)))));
  writeFileSync(join(e.filmDir, 'qc/S06/v1/program.json'), JSON.stringify({
    schema: 1, shot: 'S06', attempt: 1, kind: 'keyframe', pass: true, auto_pass: true, defects: [], suspicious_frames: [],
  }));
  const record = (harness, model) => {
    digests.qc = receipt('b', harness, model);
    writeFileSync(file, JSON.stringify(digests));
    return qc('record', '--vision', vision, '--digests', file, '--verifier-model', model, '--route', 'video-qc-b');
  };
  assert.notEqual(record('acp', 'gemini-helium').status, 0);
  assert.equal(ok(record('pi', 'muse-ember-1.1')).report.result, 'pending');
  digests.lead = receipt('c', 'codex', 'gpt-6.3-astra');
  writeFileSync(file, JSON.stringify(digests));
  const report = ok(qc('report', '--digests', file));
  assert.deepEqual(report.required_routes, ['video-qc-b']);
  assert.equal(report.result, 'pass', JSON.stringify(report));
  manifest.suites.hands.items.push({ ...manifest.suites.hands.items[0], id: 'unseen' });
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const stale = qc('report', '--digests', file);
  assert.match(stale.stdout, /"hands":\s*"untrusted"/);
  const retry = run('qc', 'pack', '--shot', 'S06', '--attempt', '2', '--kind', 'keyframe');
  assert.match(retry.stdout, /CANARY_UNTRUSTED/);
});

import {
  RESTRICTED_MAKE_ROLE,
  acceptRestrictedMakeDelivery,
  buildRestrictedMakeDispatch,
} from '../scripts/lib/dispatch.mjs';
import {
  DELIVERY_MANIFEST_FILENAME,
  probeIsolationCapability,
  runRestrictedTask,
  sha256RegularFile,
  sha256Json,
} from '../../../scripts/restricted-executor/index.mjs';

test('#692 受限制作入口：仅限明确指定的 restricted-make 创作任务，隔离未就绪即拒绝，交付由独立主控核验并选择性导入', (t) => {
  const scratch = join(import.meta.dirname, '../../../_tmp');
  mkdirSync(scratch, { recursive: true });
  const root = realpathSync(mkdtempSync(join(scratch, 'vs-692-restricted-')));
  const previousHome = process.env.HOME;
  process.env.HOME = root;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  });
  const projects = join(root, 'AI-Agent', 'Claude', 'projects');
  const library = join(projects, 'Project VideoLibrary');
  const config = join(root, 'local-values.json');
  writeFileSync(config, JSON.stringify({ paths: { video_library: library } }));
  const previousConfig = process.env.AI_WORKSPACE_LOCAL_VALUES;
  process.env.AI_WORKSPACE_LOCAL_VALUES = config;
  t.after(() => {
    if (previousConfig === undefined) delete process.env.AI_WORKSPACE_LOCAL_VALUES;
    else process.env.AI_WORKSPACE_LOCAL_VALUES = previousConfig;
  });
  const filmDir = join(library, 'film-demo');
  const shotDir = join(filmDir, 'shots', 'S01');
  const outputDir = join(root, 'isolated-out');
  const importDir = join(filmDir, 'shots', 'S01', 'derived');
  mkdirSync(shotDir, { recursive: true });
  writeFileSync(join(filmDir, 'film.json'), JSON.stringify({ codename: 'demo-692', title: 'Demo 692', status: 'active' }));
  const sourceFrame = join(shotDir, 'keyframe-base.svg');
  writeFileSync(sourceFrame, '<svg width="160" height="90"><rect width="160" height="90" fill="#222"/></svg>\n', 'utf8');
  const beforeHash = sha256RegularFile(sourceFrame);

  const opus56 = { ok: true, session_id: 'vs-exec-56', current_route: { harness: 'cc', model: 'claude-opus-5-6' } };
  const leadAstra = { ok: true, session_id: 'vs-lead-astra', current_route: { harness: 'codex', model: 'gpt-6.3-astra' } };
  const manifest = {
    task_id: 'vs-s01-lighting',
    domain: 'video',
    goal: '基于 S01 基准帧生成夜景布光派生版本',
    readable_inputs: [{ id: 'kf', mount_name: 'keyframe-base.svg', source_path: sourceFrame, sha256: beforeHash }],
    writable_output_dir: outputDir,
    forbidden_targets: ['workbench', 'skills', 'credentials', 'governance'],
    allowed_tools: ['read_input', 'write_output', 'transform_asset', 'node_restricted'],
    deliverables: [{ path: 'derived/s01-night.svg', kind: 'svg', required: true }],
    acceptance_criteria: [{ id: 'AC1', description: '输出夜景派生 SVG 且原件未改动' }],
    locked_spec: {
      requirements: 'S01 夜景布光派生',
      route: 'restricted-video-make',
      workflow: 'lead-prepare -> isolated-launcher -> lead-accept',
      model: 'claude-opus-5-6',
      budget: { credits: 0 },
      standards: 'svg-valid-and-orig-unchanged',
    },
  };

  // 反例 1：拒绝非 restricted-make 角色（含 lead / make / qc）
  for (const forbiddenRole of ['lead', 'make', 'qc']) {
    assert.throws(
      () => buildRestrictedMakeDispatch(filmDir, {
        role: forbiddenRole,
        manifest,
        executorDigest: opus56,
        controllerDigest: leadAstra,
        isolationProbe: { available: true, enforced: true, backend: 'macos-seatbelt', platform: 'darwin', gap: null, reason: null, checks: {} },
      }),
      (err) => err.ruleCode === 'FORBIDDEN_RESTRICTED_ROLE',
    );
  }

  // 反例 2：隔离能力未就绪时必须立即拒绝（fail-closed）
  assert.throws(
    () => buildRestrictedMakeDispatch(filmDir, {
      role: RESTRICTED_MAKE_ROLE,
      manifest,
      executorDigest: opus56,
      controllerDigest: leadAstra,
      isolationProbe: { available: false, enforced: false, backend: null, platform: 'linux', gap: 'NO_BWRAP_BINARY', reason: '无隔离能力' },
    }),
    (err) => err.ruleCode === 'ISOLATION_UNAVAILABLE',
  );

  // 反例 3：主控为 Opus 5.6 时拒绝
  assert.throws(
    () => buildRestrictedMakeDispatch(filmDir, {
      role: RESTRICTED_MAKE_ROLE,
      manifest,
      executorDigest: { ok: true, session_id: 'vs-exec-neon', current_route: { harness: 'acp', model: 'gemini-4-neon' } },
      controllerDigest: opus56,
      isolationProbe: { available: true, enforced: true, backend: 'macos-seatbelt', platform: 'darwin', gap: null, reason: null, checks: {} },
    }),
    (err) => err.ruleCode === 'FORBIDDEN_CONTROLLER_IDENTITY',
  );

  // 反例 4：可写输出目录落在片子目录内（可能改写原件或片子控制文件）时拒绝
  assert.throws(
    () => buildRestrictedMakeDispatch(filmDir, {
      role: RESTRICTED_MAKE_ROLE,
      manifest: { ...manifest, writable_output_dir: join(filmDir, 'shots', 'S01', 'out') },
      executorDigest: opus56,
      controllerDigest: leadAstra,
      isolationProbe: { available: true, enforced: true, backend: 'macos-seatbelt', platform: 'darwin', gap: null, reason: null, checks: {} },
    }),
    (err) => err.ruleCode === 'OUTPUT_DIR_IN_FILM_ROOT',
  );

  // 反例 5：禁止把片子控制文件 film.json 当成可读输入暴露给受限执行者
  assert.throws(
    () => buildRestrictedMakeDispatch(filmDir, {
      role: RESTRICTED_MAKE_ROLE,
      manifest: {
        ...manifest,
        readable_inputs: [{ id: 'ctrl', mount_name: 'film.json', source_path: join(filmDir, 'film.json') }],
      },
      executorDigest: opus56,
      controllerDigest: leadAstra,
      isolationProbe: { available: true, enforced: true, backend: 'macos-seatbelt', platform: 'darwin', gap: null, reason: null, checks: {} },
    }),
    (err) => err.ruleCode === 'INPUT_PATH_FORBIDDEN',
  );

  const wb = join(projects, 'Project ClaudeHome', 'scripts');
  mkdirSync(wb, { recursive: true });
  writeFileSync(join(wb, 'fixture.mjs'), 'export default 1;');
  assert.throws(() => buildRestrictedMakeDispatch(filmDir, {
    manifest: { ...manifest, readable_inputs: [{ id: 'code', mount_name: 'fixture.mjs',
      source_path: join(wb, 'fixture.mjs') }] },
    executorDigest: opus56, controllerDigest: leadAstra,
  }), { ruleCode: 'INPUT_PATH_FORBIDDEN' });

  // 身份是夹具，只验证 OS 和主控进程内的接收合同。
  const liveProbe = probeIsolationCapability();
  if (!liveProbe.available) {
    assert.notEqual(process.platform, 'darwin');
    assert.throws(() => buildRestrictedMakeDispatch(filmDir, {
      manifest, executorDigest: opus56, controllerDigest: leadAstra,
    }), { ruleCode: 'ISOLATION_UNAVAILABLE' });
    return;
  }
  const dispatched = buildRestrictedMakeDispatch(filmDir, {
    role: RESTRICTED_MAKE_ROLE,
    manifest,
    executorDigest: opus56,
    controllerDigest: leadAstra,
    command: [process.execPath, '{{TASK_DIR}}/make.mjs'],
    isolationProbe: liveProbe,
  });
  assert.equal(dispatched.role, RESTRICTED_MAKE_ROLE);
  assert.equal(dispatched.mode, 'disabled');
  assert.equal(dispatched.available, false);
  assert.equal(dispatched.gap, 'HOST_ATTESTATION_UNAVAILABLE');
  assert.equal('launcher' in dispatched, false);
  assert.match(dispatched.note, /宿主.*会话.*派工拒绝/);
  assert.equal(dispatched.isolation.enforced, true);
  assert.equal('create_worker' in dispatched, false);
  assert.equal('send_to_session' in dispatched, false);
  assert.ok(dispatched.forbidden.includes('bypassPermissions'));

  {
    const receipt = runRestrictedTask({
      manifest,
      executorDigest: opus56,
      controllerDigest: leadAstra,
      command: [process.execPath, '{{TASK_DIR}}/make.mjs'],
      stagedFiles: [{
        name: 'make.mjs',
        content: `
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const src = readFileSync(join(process.env.RESTRICTED_INPUT_DIR, 'keyframe-base.svg'), 'utf8');
const out = src.replace('#222', '#0b1437');
mkdirSync(join(process.env.RESTRICTED_OUTPUT_DIR, 'derived'), { recursive: true });
writeFileSync(join(process.env.RESTRICTED_OUTPUT_DIR, 'derived', 's01-night.svg'), out, 'utf8');
writeFileSync(join(process.env.RESTRICTED_OUTPUT_DIR, 'derived', 's01-alt.svg'), out.replace('#0b1437', '#1a2040'), 'utf8');
const sha = (s) => createHash('sha256').update(s).digest('hex');
writeFileSync(join(process.env.RESTRICTED_OUTPUT_DIR, ${JSON.stringify(DELIVERY_MANIFEST_FILENAME)}), JSON.stringify({
  task_id: process.env.RESTRICTED_TASK_ID,
  manifest_sha256: process.env.RESTRICTED_MANIFEST_SHA256,
  locked_spec: ${JSON.stringify(manifest.locked_spec)},
  artifacts: [
    { path: 'derived/s01-night.svg', sha256: sha(out) },
    { path: 'derived/s01-alt.svg', variant_of: 'derived/s01-night.svg', sha256: sha(out.replace('#0b1437', '#1a2040')) },
  ],
  verification_results: [{ check: 'svg-output', passed: true }],
  unfinished_items: [],
  risks: [],
  out_of_scope_findings: [],
}, null, 2));
`,
      }],
    });
    assert.equal(receipt.ok, true, receipt.stderr_sanitized);
    assert.equal(sha256RegularFile(sourceFrame), beforeHash);

    // 独立主控通过 acceptRestrictedMakeDelivery 核验并只导入批准产物
    const intake = {
      manifest,
      executionReceipt: receipt,
      executorDigest: opus56,
      controllerDigest: leadAstra,
      review: {
        decision: 'approve',
        criteria_verdicts: { AC1: 'pass' },
        approved_artifacts: ['derived/s01-night.svg'],
      },
      importTargetDir: importDir,
    };
    const accept = overrides => acceptRestrictedMakeDelivery(filmDir, { ...intake, ...overrides });
    assert.throws(() => accept({ executorDigest: undefined }), { ruleCode: 'IDENTITY_UNPROVEN' });
    assert.throws(() => accept({ executionReceipt: structuredClone(receipt) }),
      { ruleCode: 'UNTRUSTED_EXECUTION_RECEIPT' });
    for (const key of Object.keys(receipt.isolation_proof.self_probe_checks)) {
      const fake = structuredClone(receipt);
      const proof = fake.isolation_proof;
      proof.self_probe_checks[key] = 'LEAK';
      delete proof.proof_sha256;
      proof.proof_sha256 = sha256Json(proof);
      assert.throws(() => accept({ executionReceipt: fake }), { ruleCode: 'ISOLATION_UNPROVEN' });
    }
    assert.equal(existsSync(importDir), false);
    const accepted = accept({});
    assert.equal(accepted.ok, true);
    assert.equal(accepted.film, 'demo-692');
    assert.equal(accepted.imported_artifacts.length, 1);
    assert.deepEqual(accepted.skipped_artifacts, ['derived/s01-alt.svg']);
    assert.ok(readFileSync(join(importDir, 'derived', 's01-night.svg'), 'utf8').includes('#0b1437'));
  }
});

test('#750 旧片新版本开拍前按主控路由派工并登记，不能与已有制作冲突', () => {
  withFilm('vs-pre-lead-', f => {
    mkdirSync(join(f.filmDir, 'v2'));
    const dispatch = (...args) => runVs(['dispatch', 'lead', '--film', f.filmDir, '--json', ...args], f.env);
    const result = dispatch();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const routes = JSON.parse(readFileSync(new URL('../../../sync/video-routes.json', import.meta.url)));
    const [lead] = routes.routes.find(r => r.id === 'video-lead').candidates;
    assert.deepEqual(json(result).allowed_readbacks, [lead.agentKind + '/' + lead.model]);
    assert.equal(dispatch('--unavailable', lead.model).status, 2);
    const receipt = runtimeReceipt({ modelGroup: 'video-lead' });
    receipt.effective = { harness: lead.agentKind, model: lead.model };
    assert.equal(record(f, 'lead', receipt).res.status, 0);
    assert.equal(JSON.parse(readFileSync(join(f.filmDir, 'workers.jsonl'), 'utf8').trim()).model_group, 'video-lead');
    const file = join(f.root, 'crew.json');
    writeFileSync(file, JSON.stringify({ make: { ok: true, session_id: 'make', current_route: receipt.effective } }));
    assert.equal(dispatch('--digests', file).status, 2);
  });
});

test('#763 旧片命令保留任务与职责，同文去重，冲突退回原派单方，重试只生成模板', () => {
  withFilm('vs-task-', (f) => {
    const task = '只改第 3 镜灯光';
    const records = ['workers.jsonl', 'orders.jsonl'].map(name => join(f.filmDir, name));
    const snapshot = () => records.map(path => existsSync(path) ? readFileSync(path, 'utf8') : null);
    const before = snapshot();
    const file = join(f.root, 'digests.json');
    writeFileSync(file, JSON.stringify({ make: { ok: true, session_id: 'maker', current_route: { model: 'gpt-6.3-astra', harness: 'codex' } } }));
    for (const role of ['lead', 'make', 'qc']) {
      const run = (...args) => runVs(['dispatch', role, '--film', f.filmDir, '--digests', file, ...args], f.env);
      const baseline = json(run());
      for (const args of [[], ['--prompt', task], ['--message', task], ['--prompt', task, '--message', task]]) {
        const tpl = json(run(...args));
        assert.deepEqual(tpl.allowed_readbacks, baseline.allowed_readbacks);
        const texts = role === 'lead' ? [tpl.send_to_session.message] : role === 'qc' ? [tpl.create_worker.initial_task] :
          [tpl.send_to_session.message, tpl.create_worker.initial_task];
        for (const body of texts) {
          assert.match(body, { lead: /director_session.*active/, make: /镜头契约.*下单前过门禁.*【已收尾】/, qc: /questions\.json.*独立看图验片.*vision\.json/ }[role]);
          assert.equal(body.split(task).length - 1, args.length ? 1 : 0);
        }
      }
      const conflict = run('--prompt', task, '--message', '改第 4 镜');
      assert.equal(conflict.status, 2);
      assert.match(conflict.stderr, /原派单方/);
      assert.equal(conflict.stdout.trim(), '');
    }
    assert.deepEqual(snapshot(), before);
  });
});

test('#763 返修与恢复契约只缩小局部复核，保留全片验收和暂停条件', () => {
  const skill = readFileSync(join(SKILL_ROOT, 'SKILL.md'), 'utf8');
  assert.match(skill, /同一镜头、同一版本一次汇总反馈，已结项无新证据不重开/);
  assert.match(skill, /受影响镜头和前后衔接，其他获准且独立的镜头继续/);
  assert.match(skill, /开拍和成片两次方向验收、原签名与全片必验项/);
  assert.match(skill, /不重复派工、不重复下单。授权和签名仍有效就不重复询问/);
  assert.match(skill, /范围指纹不符、签名失效或用户叫停时按原规则暂停/);
  assert.match(skill, /不另发消息、调用模型、付费或上传/);
});

test('实际 dispatch 同轮交付楼梯备料与声音，旧屋实收前不释放尾帧动作', async () => {
  const { planPilot } = await import('../scripts/lib/pilot.mjs');
  withFilm('parallel-', f => {
    const sha = 'a'.repeat(64);
    const shots = ['灯','楼梯','贴补丁','新屋'].map((id,i)=>({
      id, segment:['1','2','2','3'][i], scene:['旧屋','楼梯','楼梯','新屋'][i],
      action:id, first:'p'+i, last:'p'+(i+1), axis:'北', seconds:[10,5,5,10][i],
      lines:i===0?[{id:'L',speaker:'父亲',visible:true}]:[], listener:i===1?'孩子':null,
      interaction:i===2, contact:i===2?{frame:400,pose:'按住纸灯'}:null,
      dependsOn:i===2?['灯']:[],
    }));
    const pilot = {shots,version:1,fps:24,clock:{startedAt:0,now:10},
      capabilities:{audio:true,pixels:true,playback:true},track:{sha256:sha,lines:[
        {id:'L',shot:'灯',speaker:'父亲',start:60,end:100,phonemes:[{symbol:'a',start:60,end:100}]},
      ]}};
    const {timeline,digest} = planPilot(pilot);
    const board = timeline.map(s=>({...s,version:1,start_sec:s.start/24,end_sec:s.end/24}));
    writeFileSync(join(f.filmDir,'shots.json'),JSON.stringify(board));
    const path = join(f.filmDir,'work.json');
    const tasks = ['video','prepare','video','music'].map((kind,i)=>({
      kind,id:'t'+i,orderId:'o'+i,shot:shots[i].id,inputSha:sha,dependsOn:[],
    }));
    const plan = {codename:'synth-film',pilot,tasks,receipts:[]};
    function dispatch(change={}, role='make', error) {
      writeFileSync(path,JSON.stringify({...plan,...change}));
      const r = runVs(['dispatch',role,'--film',f.filmDir,'--plan',path,'--prompt','只做本轮','--json'],f.env);
      if (error) {
        assert.notEqual(r.status,0);
        assert.match(r.stdout+r.stderr,error);
        return;
      }
      assert.equal(r.status,0,r.stdout+r.stderr);
      return json(r);
    }
    const ids = p=>p.templates.flatMap(t=>JSON.parse(t.send_to_session.message.split('\n').at(-1)).map(w=>w.id));
    assert.deepEqual(ids(dispatch()),['t1','t3']);
    pilot.preview = {digest,media:sha,audio:sha,playable:true,at:5};
    pilot.approval = {digest,media:sha,approved:true,record:'离线'};
    const order = {type:'order',order_id:'o0',input_sha:sha,shot:'灯',step:'video',version:1};
    const ledger = join(f.filmDir,'orders.jsonl');
    writeFileSync(ledger,JSON.stringify(order)+'\n');
    const pending = dispatch();
    assert.deepEqual(ids(pending),['t1','t3']);
    const events = [];
    const finish = pending.templates.map(t=>{
      assert.match(t.send_to_session.message,/按镜头契约.*[\s\S]*只做本轮/);
      events.push(['启动',t.segment,pilot.clock.now]);
      return ()=>events.push(['结束',t.segment,pilot.clock.now]);
    });
    pilot.clock.now++;
    finish.forEach(fn=>fn());
    assert.deepEqual(events,[['启动','2',10],['启动','3',10],['结束','2',11],['结束','3',11]]);
    assert.match(dispatch({seats:2}).blocked.find(b=>b.id==='t3').reason,/席位/);
    dispatch({seats:5},'make',/席位/);
    dispatch({},'lead',/make/);
    dispatch({pilot:{...pilot,version:2}},'make',/版本/);
    tasks[1].dependsOn=['missing'];
    dispatch({},'make',/缺依赖/);
    tasks[1].dependsOn=['t3'];
    tasks[3].dependsOn=['t1'];
    dispatch({},'make',/成环/);
    tasks[1].dependsOn=tasks[3].dependsOn=[];
    const done = i=>({...tasks[i],version:1,status:'received',verified:true});
    plan.receipts=[done(1),done(3),{...done(0),sha256:sha,frames:240,cuts:[0,240]}];
    writeFileSync(ledger,JSON.stringify(order)+'\n'+JSON.stringify({type:'collect',order_id:'o0',files:[{sha256:sha}]})+'\n');
    pilot.clock.now++;
    assert.deepEqual(ids(dispatch()),['t2']);
    pilot.clock.pauses=[{start:12}];
    assert.deepEqual(ids(dispatch()),[]);
    pilot.clock.pauses=[];
    plan.receipts.push({...done(2),status:'unknown'});
    assert.deepEqual(ids(dispatch()),[]);
  });
});

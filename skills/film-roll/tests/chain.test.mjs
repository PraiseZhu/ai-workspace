// 总单 #904 SC1–SC3、SC5 串联合成回放（只用合成数据，不调用真实 gh）
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, lstatSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adoptProject } from '../../video-studio/scripts/lib/film.mjs';
import { recordIntent } from '../../video-studio/scripts/lib/intent.mjs';
import { hash as castHash } from '../../film-cast/scripts/lib/trace.mjs';
import { check, open, boardContentDigest } from '../scripts/roll.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const BOARD_CLI = join(ROOT, 'skills/film-board/scripts/board.mjs');
const ROLL_CLI = join(ROOT, 'skills/film-roll/scripts/roll.mjs');
const VS_BIN = join(ROOT, 'skills/video-studio/scripts/vs.mjs');
const VS_RECONCILE = join(ROOT, 'skills/video-studio/scripts/vs-reconcile.mjs');
const SKILL_VS = join(ROOT, 'skills/video-studio');

const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
function snapshot(root) {
  const out = {};
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = relative(root, full);
      const st = lstatSync(full);
      if (st.isDirectory()) { out[rel + '/'] = 'dir'; walk(full); } else out[rel] = sha(full);
    }
  };
  walk(root);
  return out;
}
const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', ...args]);

function makeGhTrap(dir) {
  const bin = join(dir, '.fake-bin');
  const log = join(dir, '.gh-calls.log');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'gh'), '#!'+ '/' + 'bin/sh\necho called >> "$GH_TRAP_LOG"\nexit 99\n');
  chmodSync(join(bin, 'gh'), 0o755);
  return {
    env: { ...process.env, GH_TRAP_LOG: log, PATH: `${bin}:${process.env.PATH}` },
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).length : 0),
  };
}

function mockGh(repo) {
  const issues = []; const links = [];
  const stats = { calls: 0, createIssue: 0, linkSubIssue: 0, patchIssue: 0, listIssues: 0 };
  let next = 10;
  const gh = (path, data, mode) => {
    stats.calls += 1;
    if (path === 'repos/' + repo && !data) return { private: true, full_name: repo };
    if (path.startsWith('repos/' + repo + '/issues?') && !data && mode === 'pages') { stats.listIssues += 1; return [issues.map((i) => ({ ...i }))]; }
    if (/\/issues\/\d+\/sub_issues\?/.test(path) && !data && mode === 'pages') {
      const prefix = path.split('?')[0];
      return [links.filter((l) => l.path === prefix).map((l) => issues.find((i) => i.id === l.sub_issue_id)).filter(Boolean)
        .map((i) => ({ id: i.id, number: i.number, title: i.title }))];
    }
    if (path === 'repos/' + repo + '/issues' && data && (!mode || mode === 'POST')) {
      stats.createIssue += 1; const number = next++; const c = { number, id: number * 100, title: data.title, body: data.body };
      issues.push(c); return { number, id: c.id };
    }
    if (path.endsWith('/sub_issues') && data) { stats.linkSubIssue += 1; links.push({ path, sub_issue_id: data.sub_issue_id }); return { ok: true }; }
    if (mode === 'PATCH' && data) {
      stats.patchIssue += 1; const number = Number(path.split('/').at(-1)); const f = issues.find((i) => i.number === number);
      if (f) { f.title = data.title; f.body = data.body; } return { number, title: data.title };
    }
    throw new Error('unexpected gh call ' + path);
  };
  return { gh, stats };
}

const writeCast = (filmDir, kind, { phase = '已定稿', reply = '通过' } = {}) => {
  const folder = join(filmDir, 'cast', kind);
  mkdirSync(folder, { recursive: true });
  if (phase === '候选') {
    writeFileSync(join(folder, 'manifest.json'), JSON.stringify({ kind, phase, labels: [], images: [] }));
    return folder;
  }
  writeFileSync(join(folder, 'asset.png'), 'cast-' + kind);
  const h = castHash('cast-' + kind);
  writeFileSync(join(folder, 'manifest.json'), JSON.stringify({ kind, phase, labels: ['正面'], acceptance: { reply, sha: h }, preview: { file: 'asset.png' }, images: [{ file: 'asset.png', sha: h }] }));
  return folder;
};

// 合成旧片：跨场景预览 + 品牌尾卡，三组设定先缺本人选择，意图核对已确认
function legacyFilm(t, name) {
  mkdirSync(join(ROOT, '_tmp'), { recursive: true });
  const root = mkdtempSync(resolve(ROOT, '_tmp', 'replay-' + name + '-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const filmDir = join(root, 'film');
  mkdirSync(filmDir, { recursive: true });
  writeFileSync(join(filmDir, 'film.json'), JSON.stringify({
    codename: 'replay-demo', duration_sec: 28, aspect: '16:9', fps: 24, resolution: '1920x1080',
    egress_allowlist: [{ pattern: 'refs/photos/**', services: ['mivo'] }], status: 'active',
    director_session: 'dev-local::sess-lead',
  }, null, 2));
  adoptProject({ projectDir: filmDir, legacyMigrate: true });
  writeFileSync(join(filmDir, 'note.txt'), 'intent evidence');
  recordIntent(filmDir, 'add', { id: 'i1', quote: '保持预览切点不变', message: 'm1' });
  recordIntent(filmDir, 'answer', { id: 'i1', status: '已做', evidence: 'note.txt' });
  const cast = {
    character: writeCast(filmDir, '角色', { phase: '候选' }),
    props: writeCast(filmDir, '道具', { reply: '  ' }),
    scene: writeCast(filmDir, '场景', { reply: '  ' }),
  };
  const board = join(filmDir, 'board', 'v1');
  const input = { text: '', repo: 'demo/replay-film', film: filmDir, board, code: 'replay-demo',
    spec: { model: 'sample', aspect: '16:9' }, newModel: false, newStyle: false, ...cast };
  return { root, filmDir, board, input, trap: makeGhTrap(root) };
}

const missingMedia = ['ffmpeg', 'ffprobe'].filter(tool =>
  spawnSync(tool, ['-version']).error?.code === 'ENOENT');
const mediaTest = { skip: missingMedia.length ? `缺 ${missingMedia.join('、')}，须在有工具的环境补跑` : false };

function makeMigration(root) {
  const media = join(root, 'media');
  mkdirSync(media);
  const img1 = join(media, 'a.png'); const img2 = join(media, 'b.png'); const movie = join(media, 'rough.mp4');
  const tail = join(media, 'tail.mp4');
  ff('-f', 'lavfi', '-i', 'color=c=red:s=64x64', '-frames:v', '1', img1);
  ff('-f', 'lavfi', '-i', 'color=c=blue:s=64x64', '-frames:v', '1', img2);
  ff('-f', 'lavfi', '-i', 'color=c=green:s=64x64:d=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', movie);
  ff('-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=24', '-frames:v', '48', '-c:v', 'libx264', '-preset', 'veryfast', tail);
  // SC7 形态：第一段 A 场 0–10，第二段 A 场 10–16 接 B 场 16–26，26–28 独立尾卡
  const shots = [
    { id: 'S01', scene: 'A', action: '开场', seconds: 5, lines: [{ speaker: '旁白', text: '起' }] },
    { id: 'S02', scene: 'A', action: '推近', seconds: 5, lines: [] },
    { id: 'S03', scene: 'A', action: '转身', seconds: 6, lines: [] },
    { id: 'S04', scene: 'B', action: '长廊', seconds: 5, lines: [{ speaker: '旁白', text: '转' }] },
    { id: 'S05', scene: 'B', action: '停步', seconds: 5, lines: [] },
  ];
  const migrate = {
    source: '旧片迁入：合成回放片', origin: '旧流程已确认预览粗剪',
    script: { shots },
    frames: shots.map((s, i) => ({ id: s.id, images: s.id === 'S03' ? [{ file: img1, final: true }, { file: img2, final: true }] : [{ file: i % 2 ? img2 : img1, final: true }] })),
    segments: [
      { id: 'P1', scene: 'A', ids: ['S01', 'S02'], start_sec: 0, end_sec: 10, duration_sec: 10 },
      { id: 'P2', scene: 'A', ids: ['S03', 'S04', 'S05'], start_sec: 10, end_sec: 26, duration_sec: 16 },
    ],
    segmentMap: [
      { preview_segment: 'P1', groups: [{ scene: 'A', ids: ['S01', 'S02'], start_sec: 0, end_sec: 10 }] },
      { preview_segment: 'P2', groups: [
        { scene: 'A', ids: ['S03'], start_sec: 10, end_sec: 16, shortSceneReason: '合成：预览第二段开头同场 6 秒' },
        { scene: 'B', ids: ['S04', 'S05'], start_sec: 16, end_sec: 26 },
      ] },
    ],
    movie,
    approval: { approved: true, version: 1, record: '合成：本人确认四项定稿 v1' },
    tailCard: { file: tail, sha256: sha(tail), frames: 48, fps: 24, start_sec: 26, end_sec: 28, duration_sec: 2, after_shot: 'S05' },
  };
  const migrateFile = join(root, 'migrate.json');
  writeFileSync(migrateFile, JSON.stringify(migrate, null, 2));
  return migrateFile;
}

const runJson = (args, opts = {}) => spawnSync(process.execPath, args, { encoding: 'utf8', ...opts });
const writeJson = (dir, name, data) => { const f = join(dir, name); writeFileSync(f, JSON.stringify(data)); return f; };
function migrateAndConfirm(f) {
  const migrateFile = makeMigration(f.root);
  const dry = runJson([BOARD_CLI, 'migrate', '--dry-run', f.board, migrateFile], { env: f.trap.env });
  assert.equal(dry.status, 0, dry.stderr);
  const real = runJson([BOARD_CLI, 'migrate', f.board, migrateFile], { env: f.trap.env });
  assert.equal(real.status, 0, real.stderr);
  assert.equal(f.trap.calls(), 0);
  // 旧片开单读取片子根目录的镜头契约，使用本次转档导出的同版文件。
  copyFileSync(join(f.board, 'board', 'shots.json'), join(f.filmDir, 'shots.json'));
  // 补齐本人选择（合成）
  writeCast(f.filmDir, '角色'); writeCast(f.filmDir, '道具'); writeCast(f.filmDir, '场景');
  return { dry: JSON.parse(dry.stdout), real: JSON.parse(real.stdout) };
}

const DUE = '2026-12-29T12:00:00Z';

test('同一旧片从预检、到期对账、转档开拍到完成后停止叫醒', async (t) => {
  // SC1 预检不写入，记录下一步后到期一次
  const chain = legacyFilm(t, 'chain');
  const { trap } = chain;
  const before = snapshot(chain.filmDir);
  const pre = runJson([ROLL_CLI, 'preflight', writeJson(chain.root, 'pre.json', chain.input)], { env: trap.env });
  assert.equal(pre.status, 0, pre.stderr);
  const report = JSON.parse(pre.stdout);
  assert.equal(report.ready, false);
  const state = Object.fromEntries(report.items.map((x) => [x.label, x.state]));
  for (const l of ['故事脚本', '台词', '关键分镜', '分段表']) assert.equal(state[l], 'convert', l);
  for (const l of ['角色图', '道具图', '场景图']) assert.equal(state[l], 'need_user', l);
  assert.equal(state['意图核对'], 'confirmed');
  assert.deepEqual(snapshot(chain.filmDir), before, 'preflight 不改片子目录');
  assert.equal(existsSync(join(chain.board, 'approved.json')), false);

  const set = runJson([VS_BIN, 'next', 'set', '--film', chain.filmDir, '--version', 'v1', '--step', 'await_roll',
    '--owner', 'dev-local::sess-lead', '--due-at', DUE, '--receipt', 'card-final-v1', '--at', '2026-12-29T11:00:00Z'], { env: trap.env });
  assert.equal(set.status, 0, set.stderr);
  const after = snapshot(chain.filmDir);
  const added = Object.keys(after).filter((k) => !(k in before));
  const changed = Object.keys(before).filter((k) => after[k] !== before[k]);
  assert.deepEqual(added, ['next.jsonl']);
  assert.deepEqual(changed, []);
  assert.equal(readFileSync(join(chain.filmDir, 'next.jsonl'), 'utf8').trim().split('\n').length, 1);
  assert.equal(trap.calls(), 0, 'gh 调用 0 次');

  const rec = (at) => {
    const r = runJson([VS_RECONCILE, '--film', chain.filmDir, '--at', at, '--director-device', 'dev-local', '--build-session', 'sess-build'], { env: trap.env });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).due.filter((a) => a.rule === 'next_step_due');
  };
  assert.equal(rec('2026-12-29T11:59:59Z').length, 0);
  const due = rec('2026-12-29T12:00:01Z');
  assert.equal(due.length, 1);
  assert.equal(due[0].target, 'sess-lead');
  assert.equal(due[0].role, 'director');
  assert.deepEqual(due[0].details.receipts, ['card-final-v1']);
  const control = (action, ...args) => {
    const r = runJson([VS_BIN, action, '--film', chain.filmDir, '--by', 'tester', '--quote', action, ...args], { env: trap.env });
    assert.equal(r.status, 0, r.stderr);
  };
  control('pause');
  assert.deepEqual(rec('2026-12-29T12:00:01Z'), []);
  control('resume', '--scope', 'preproduction');
  assert.deepEqual(rec('2026-12-29T11:59:59Z'), []);
  assert.deepEqual(rec('2026-12-29T12:00:01Z'), due);
  control('resume');

  await t.test('按对应表转档并保留独立尾卡，只创建一组单据', mediaTest, () => {
    const m = migrateAndConfirm(chain);
    assert.equal(m.real.summary.segments.length, 3);
    assert.ok(m.real.summary.tail_card);
    assert.deepEqual(m.real.summary.segments.map(s => [s.scene, s.start_sec, s.end_sec]),
      [['A', 0, 10], ['A', 10, 16], ['B', 16, 26]]);
    assert.equal(m.real.summary.tail_card.frames, 48);
    const ok = runJson([ROLL_CLI, 'check', writeJson(chain.root, 'ok.json', { ...chain.input, text: '开拍' })], { env: trap.env });
    assert.equal(ok.status, 0, ok.stderr);
    const checked = JSON.parse(ok.stdout);
    assert.equal(checked.segments.length, 3);
    assert.equal(trap.calls(), 0);
    const g = mockGh(chain.input.repo);
    open({ ...chain.input, text: '开拍' }, g.gh);
    assert.equal(g.stats.createIssue, 1 + checked.segments.length, '一张总单 + 每段一张子单');
  });

  for (const text of ['开工', '可以开拍了吗']) {
    const r = runJson([ROLL_CLI, 'check', writeJson(chain.root, 'neg.json', { ...chain.input, text })], { env: trap.env });
    assert.equal(r.status, 2, text);
    const g = mockGh(chain.input.repo);
    assert.throws(() => open({ ...chain.input, text }, g.gh));
    assert.equal(g.stats.calls, 0, text + ' open 外部调用应为 0');
  }
  // SC3 主控归档只上报一次，回执不重发
  const py = `
import importlib.util, json, os, sys, subprocess
from pathlib import Path
skill_root, film_dir, state_a, state_b = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]), Path(sys.argv[4])
spec = importlib.util.spec_from_file_location("vs_tick", skill_root / "scripts" / "vs-tick.py")
vt = importlib.util.module_from_spec(spec); spec.loader.exec_module(vt)
T0 = 1798545600.0  # 2026-12-29T12:00:00Z
class C:
    def __init__(s, errors=None): s.calls=[]; s.errors=errors or {}
    def call(s, m, p):
        s.calls.append((m, p)); t = p.get("target_session_id")
        if t in s.errors: raise vt.RpcError(s.errors[t], "fake")
        return {"ok": True, "target_session_id": t or "sess-new-fixer"}
env = {**os.environ, "VIDEO_STUDIO_SELF_DEVICE": "dev-local", "VIDEO_STUDIO_DIRECTOR_DEVICE": "dev-local",
       "VIDEO_STUDIO_FIXER_SESSION": "dev-local::sess-fixer", "VIDEO_STUDIO_BUILD_SESSION": "", "VIDEO_STUDIO_FILMS_ROOT": ""}
def rec(at, env):
    r = subprocess.run(["node", str(skill_root/"scripts"/"vs-reconcile.mjs"), "--film", film_dir, "--at", at,
        "--director-device", "dev-local", "--build-session", "dev-local::sess-build"], capture_output=True, text=True, check=True, env=env)
    d = json.loads(r.stdout); d["due"] = [a for a in d["due"] if a["rule"] == "next_step_due"]; return d
a = C(errors={"sess-lead": "ARCHIVED"})
for dt in (60, 300, 1800, 3600, 23*3600):
    vt.run_once(client=a, reconcile=rec, mode="ring", now=T0+dt, directory=state_a, env=env)
archived = [(p.get("target_session_id"), p.get("message","")) for m,p in a.calls if m == "sessions.dispatch"]
b = C()
for dt in (60, 300, 900):
    vt.run_once(client=b, reconcile=rec, mode="ring", now=T0+dt, directory=state_b, env=env)
active = [(p.get("target_session_id"), p.get("message","")) for m,p in b.calls if m == "sessions.dispatch"]
subprocess.run(["node", str(skill_root/"scripts"/"vs.mjs"), "next", "done", "--film", film_dir, "--version", "v1", "--step", "await_roll"], check=True, capture_output=True, text=True)
n = len(b.calls)
vt.run_once(client=b, reconcile=rec, mode="ring", now=T0+46*60, directory=state_b, env=env)
after_done = [(p.get("target_session_id"), p.get("message","")) for m,p in b.calls[n:] if m == "sessions.dispatch"]
print(json.dumps({"archived": archived, "active": active, "after_done": after_done}, ensure_ascii=False))
`;
  const r = spawnSync('python3', ['-c', py, SKILL_VS, chain.filmDir, join(chain.root, 'state-a'), join(chain.root, 'state-b')], { encoding: 'utf8', env: { ...trap.env, PYTHONDONTWRITEBYTECODE: '1' } });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.ok(out.archived.some(([target]) => target === 'sess-lead'));
  assert.equal(trap.calls(), 0);
  const escalations = out.archived.filter(([target]) => target !== 'sess-lead');
  assert.equal(escalations.length, 1, '主控已归档：只上报一次，24h 内不重复 ' + JSON.stringify(out.archived));
  assert.equal(out.active.length, 1, '同 key 不重复叫醒');
  assert.match(out.active[0][1], /card-final-v1/);
  assert.match(out.active[0][1], /不(要)?重发/);
  assert.equal(out.after_done.length, 0, 'next done 后不再叫醒');
});

test('SC5 合成整句肯定开拍：缺材料中止 → 补齐同一原消息接续只建一组；重复交付零新建；各类非开拍不启动', mediaTest, (t) => {
  const f = legacyFilm(t, 'sc5');
  migrateAndConfirm(f);
  writeCast(f.filmDir, '道具', { phase: '候选' }); // 材料不齐
  const target = { code: f.input.code, revision: 'v1', content_sha256: boardContentDigest(f.board) };
  const rec = (id, text, extra = {}) => ({ message_id: id, role: 'user', sender: 'syn-owner', private: true, kind: 'direct', text, at: '2026-12-29T08:00:00Z', target, ...extra });
  const source = join(f.root, 'private-source.json');
  writeFileSync(source, JSON.stringify([
    rec('m-ok', '确认 开拍'),
    rec('m-confirm', '确认'), rec('m-neg', '先别开拍'), rec('m-q', '确认开拍吗'), rec('m-quote', '他说“确认开拍”'),
    rec('m-cond', '如果没问题就确认开拍'), rec('m-other', '确认开拍', { sender: 'someone-else' }),
    rec('m-oldver', '确认开拍', { target: { ...target, revision: 'v0' } }),
    rec('m-retracted', '确认开拍', { retracted: true }),
  ], null, 2));
  const opts = { source, owner: 'syn-owner' };
  const cmd = (id, text, tgt = target) => ({ ...f.input, text, command: { message_id: id, owner: 'syn-owner', source, target: tgt } });

  const g = mockGh(f.input.repo);
  const before = snapshot(f.filmDir);
  assert.throws(() => check(cmd('m-ok', '确认 开拍'), opts), /缺少或无效/);
  assert.throws(() => open(cmd('m-ok', '确认 开拍'), g.gh, opts), /缺少或无效/);
  assert.deepEqual(snapshot(f.filmDir), before, '受阻零写入');
  assert.equal(g.stats.calls, 0, '受阻零外部调用');

  writeCast(f.filmDir, '道具');

  for (const [id, text, tgt] of [['m-confirm', '确认'], ['m-neg', '先别开拍'], ['m-q', '确认开拍吗'], ['m-quote', '他说“确认开拍”'],
    ['m-cond', '如果没问题就确认开拍'], ['m-other', '确认开拍'], ['m-oldver', '确认开拍', { ...target, revision: 'v0' }], ['m-retracted', '确认开拍']]) {
    const gg = mockGh(f.input.repo);
    let err;
    try { open(cmd(id, text, tgt), gg.gh, opts); } catch (e) { err = e; }
    assert.ok(err, id + ' 不应启动');
    assert.equal(gg.stats.createIssue, 0, id + ' 不应建单');
    assert.equal(gg.stats.calls, 0, id);
    assert.equal(err.exitCode, 2, id);
  }
  const first = open(cmd('m-ok', '确认 开拍'), g.gh, opts);
  const created = g.stats.createIssue;
  assert.equal(created, 4);
  const second = open(cmd('m-ok', '确认 开拍'), g.gh, opts);
  assert.deepEqual(second, first, '重复交付返回同一组');
  assert.equal(g.stats.createIssue, created, '重复交付零新建');
  let dup;
  try { open({ ...f.input, text: '开拍' }, g.gh); } catch (e) { dup = e; }
  assert.equal(dup?.ruleCode, 'DUPLICATE_ROLL');
});

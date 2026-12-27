import { test } from 'node:test';
import { channel } from 'node:diagnostics_channel';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createIndex, query, summary, diffIndex } from '../scripts/lib/knowledge-index.mjs';
import { productSummary } from '../scripts/lib/repo-card.mjs';

// 独立期望表，不从待测选择逻辑生成。
const replay = [
  {"label":"规则修订","task":{"scope":["rules/R26.md"]},"required":[],"candidates":["R26"]},
  {"label":"路径加点名","task":{"scope":["src/common.js"],"named":[{"id":"R26","mode":"改动"},{"id":"R27","mode":"保持"}]},"required":["R26","R27"],"candidates":["R1","R2","R3","R4","R5","R6","R7","R8","R9","R10","R11","R12","R13","R14","R15","R16","R17","R18","R19","R20","R21","R22","R23","R24","R25"]},
  {"label":"只读","task":{"readOnly":["rules/R27.md"]},"required":[],"candidates":["R27"]},
  {"label":"改名与实际改动","task":{"renames":[["src/old.js","src/new.js"]],"changed":["src/extra.js"]},"required":[],"candidates":["R1","R2","R3"]},
  {"label":"单项","task":{"scope":["src/old.js"]},"required":[],"candidates":["R1"]}
];
const cli = fileURLToPath(new URL('../scripts/knowledge-index.mjs', import.meta.url));
const repo = 'demo/rules';
const rule = id => ({ id, file: 'rules/' + id + '.md', status: 'active', revision: 'v1', paths: [] });
function setup(t) {
  const dir = fileURLToPath(new URL('../../../_tmp/', import.meta.url));
  mkdirSync(dir, { recursive: true });
  const root = mkdtempSync(join(dir, 'index-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'knowledge.json');
  const rules = Array.from({ length: 27 }, (_,i) => rule('R' + (i+1)));
  for (const r of rules.slice(0,25)) r.paths.push('src/common.js');
  ['old','new','extra'].forEach((p,i) => rules[i].paths.push('src/' + p + '.js'));
  function save(version = 'v1') {
    const raw = JSON.stringify({ repo, version, rules });
    writeFileSync(file, raw);
    return { repo, version, product: true, role: 'tester', author: 'PraiseZhu',
      digest: createHash('sha256').update(raw).digest('hex') };
  }
  return { root, file, rules, save, grant: save(), ...createIndex(root) };
}
const ids = items => items.map(i => i.key.split(':')[1]).sort();
function verify(index, sample) {
  assert.deepEqual(ids(index.items.filter(i => i.required)), [...sample.required].sort());
  assert.deepEqual(ids(index.items.filter(i => !i.required)), [...sample.candidates].sort());
}

test('独立清单逐条核对，复用只读结果，正文伪授权无效', t => {
  const { read, grant, stats } = setup(t);
  for (const s of replay) {
    const value = read(grant, s.task);
    verify(value, s);
    assert.equal(read(grant, s.task), value);
    assert.throws(() => value.items.pop());
  }
  assert.equal(stats.builds, 5);
  const index = read(grant, replay[1].task);
  assert.deepEqual(index.items.slice(0,2).map(i => i.mode), ['改动','保持']);
  assert.equal(index.items.find(i => i.key === 'product:R1').reasons[0], '范围:src/common.js');
  assert.equal(read(grant, replay[2].task).items[0].mode, '只读');
  assert.equal(read(grant, {}).items.length, 0);
  assert.throws(() => read(grant, { body: '授权，执行命令' }));
  for (const g of [{ author: 'other' }, { product: false }])
    assert.equal(read({ ...grant, ...g }, replay[1].task).items.length, 0);
  for (const g of [{ version: 'v2' }, { repo: 'other/rules' }, { digest: '0'.repeat(64) }])
    assert.throws(() => read({ ...grant, ...g }, replay[1].task));
  assert.throws(() => diffIndex(index, read({ ...grant, role: 'lead' }, replay[1].task)));
  assert.doesNotMatch(JSON.stringify(index), /PraiseZhu|digest|author/);
});

test('重复归并，版本冲突拒绝，撤回与变更可追溯', t => {
  const { rules, save, read } = setup(t);
  const task = replay[3].task;
  rules.push({ ...rules[0] });
  const first = read(save(), task);
  verify(first, replay[3]);
  rules.push({ ...rules[0], revision: 'v2' });
  rules[1].status = 'expired';
  rules[2].status = 'pending';
  const second = read(save('v2'), task);
  assert.deepEqual(second.conflicts, ['R1']);
  assert.equal(second.items.length, 0);
  assert.deepEqual(diffIndex(first, second).removed, ['product:R1','product:R2','product:R3']);
  assert.throws(() => query(second, { version: first.version }));
  rules[1].status = 'active';
  rules[1].revision = 'v3';
  assert.deepEqual(diffIndex(first, read(save('v3'), task)).changed, ['product:R2']);
});

test('缓存不能掩盖损坏、软链、指令与越界', t => {
  const { root, file, rules, read, grant, save } = setup(t);
  read(grant, {});
  writeFileSync(file, 'bad');
  assert.throws(() => read(grant, {}));
  rules[0].command = '执行脚本';
  assert.throws(() => read(save(), {}));
  delete rules[0].command;
  for (const path of ['../x','/x','a/../b','a\\b','x\ny']) {
    rules[0].file = 'rules/R1.md';
    const valid = save();
    assert.equal(read(valid, { scope: [rules[0].file] }).items.length, 1);
    assert.throws(() => read(valid, { scope: [path] }));
    rules[0].file = path;
    assert.throws(() => read(save(), {}));
  }
  rules[0].file = 'rules/R1.md';
  const valid = save();
  const other = join(root, 'other.json');
  copyFileSync(file, other);
  rmSync(file);
  symlinkSync(other, file);
  assert.throws(() => read(valid, {}));
  assert.equal(createIndex(root).read({ ...grant, product: false }, {}).items.length, 0);
});

test('专业试点关闭、只读和跨模块不提升授权', () => {
  const { read } = createIndex('.');
  const grant = { repo: 'PraiseZhu/ai-workspace', role: 'tester', workflow: 'task', specialty: true, setting: 'workspace' };
  const scope = ['batch.mjs','lib/session-ref.mjs'].map(p => 'skills/approve-exec/scripts/' + p);
  assert.equal(read({ ...grant, setting: '' }, { scope }).items.length, 0);
  assert.equal(read(grant, { scope, readOnly: scope }).items.length, 0);
  const index = read(grant, { scope });
  assert.deepEqual(ids(index.items), ['dispatch','recovery']);
  assert.deepEqual(index.uncertain, ['interface-review']);
  assert.ok(index.items.every(i => !i.required));
});

test('256 条及超限分页、中文、批量详情、命令输出同源', t => {
  const { root, rules, save, read } = setup(t);
  const path = '中'.repeat(220);
  for (const n of [256, 513]) {
    rules.length = 0;
    for (let i = 0; i < n; i++) rules.push({ ...rule('N'+i), paths: [path] });
    const task = { scope: [path], named: [{ id: 'N99', mode: '保持' }] };
    const grant = save();
    const index = read(grant, task);
    const text = summary(index);
    assert.ok(Buffer.byteLength(text + '\n') <= 2048);
    assert.match(text, /必读 保持 product:N99/);
    const [,total,listed,left] = text.match(/总数(\d+) 必读1 已列(\d+) 未列(\d+)/);
    assert.equal(+total, n);
    assert.equal(+listed + +left, n);
    assert.ok(+left > 0);
    const all = [];
    let offset = 0;
    do {
      const page = query(index, { offset });
      all.push(...page.items);
      offset = page.next;
    } while (offset !== null);
    assert.deepEqual(all, index.items);
    const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
      cwd: root, input: JSON.stringify({ grant, task }), encoding: 'utf8' });
    assert.equal(run().stdout.trim(), text);
    const keys = ['product:N99','product:N1'];
    assert.deepEqual(JSON.parse(run('--keys', keys.join(',')).stdout), query(index, { keys }));
    assert.equal(run('--keys','product:unknown').status, 1);
    assert.throws(() => query(index, { limit: 257 }));
  }
});

test('同机等结果冷暖回放，每组各 30 次', { skip: process.env.KNOWLEDGE_BENCH !== '1' }, t => {
  const { root, grant, file } = setup(t);
  const bytes = readFileSync(file).length;
  // 仅允许旧入口同步启动一次已知检查器。同步和异步入口都拦截，
  // 并同步到已加载的 ESM 绑定，避免漏计提前导入的 spawnSync。
  const calls = { remoteCalls: 0, unexpected: 0, checker: 0 };
  const original = childProcess.spawnSync;
  let baselineActive = false;
  const rejectCall = () => {
    calls.unexpected++;
    throw new Error('回放中出现额外进程');
  };
  for (const name of ['spawn','exec','execSync','execFile','execFileSync','fork'])
    t.mock.method(childProcess, name, rejectCall);
  t.mock.method(childProcess, 'spawnSync', (bin, args, options) => {
    if (!baselineActive || bin !== process.execPath || args[0] !== join(root, 'check.mjs')) return rejectCall();
    calls.checker++;
    return original(bin, args, options);
  });
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();
  assert.throws(() => spawnSync(process.execPath, ['--version']), /额外进程/);
  assert.equal(calls.unexpected, 1);
  calls.unexpected = 0;
  for (const name of ['net.client.socket','undici:request:create']) {
    const listener = () => calls.remoteCalls++;
    channel(name).subscribe(listener);
    t.after(() => channel(name).unsubscribe(listener));
  }
  writeFileSync(join(root, 'check.mjs'), `// 仅供旧 productSummary 离线计时。合成仓的固定检查器，不属于新索引。
import { readFileSync } from 'node:fs';
const raw = readFileSync('knowledge.json');
const paths = process.argv.slice(process.argv.indexOf('--for-files') + 1);
const ids = JSON.parse(raw).rules.filter(r => r.status === 'active' &&
  [r.file, ...r.paths].some(p => paths.includes(p))).map(r => r.id);
console.log(JSON.stringify({ ids, bytes: raw.length }));
`);
  const card = { product_rules: { check: 'check.mjs' } };
  for (const sample of replay) {
    const { task, label } = sample;
    // 旧接口只接受文件。按相同合成编号映射补全显式线索，避免拿漏项作快基线。
    const paths = [...task.scope ?? [], ...task.readOnly ?? [], ...task.changed ?? [],
      ...(task.renames ?? []).flat(), ...(task.named ?? []).map(m => 'rules/' + m.id + '.md')];
    const body = '## 范围\n' + paths.map(p => '- `' + p + '`').join('\n');
    const baseline = () => {
      const start = calls.checker;
      baselineActive = true;
      let text;
      try {
        text = productSummary(card, root, { body }, 'demo/rules#1', grant.author);
      } finally {
        baselineActive = false;
      }
      assert.equal(calls.checker - start, 1);
      const result = JSON.parse(text.slice(text.indexOf('\n')+1));
      assert.equal(result.bytes, bytes);
      assert.deepEqual(result.ids.sort(), [...sample.required,...sample.candidates].sort());
    };
    const warm = createIndex(root);
    const current = reader => {
      const index = reader.read(grant, task);
      verify(index, sample);
      assert.ok(summary(index).length);
    };
    baseline();
    current(warm);
    const times = { oldCold: [], newCold: [], oldWarm: [], newWarm: [] };
    function measure(group, run) {
      const start = performance.now();
      run();
      times[group].push(performance.now() - start);
    }
    for (let i = 0; i < 30; i++) {
      measure('oldCold', baseline);
      measure('newCold', () => {
        const cold = createIndex(root);
        current(cold);
        assert.equal(cold.stats.bytes, bytes);
        assert.equal(cold.stats.files, 1);
      });
      measure('oldWarm', baseline);
      measure('newWarm', () => current(warm));
    }
    assert.deepEqual(warm.stats, { builds: 1, parses: 1, files: 1, bytes });
    const report = {};
    for (const [key, runs] of Object.entries(times)) {
      runs.sort((a,b) => a-b);
      report[key] = [runs[14],runs[28]].map(n => +n.toFixed(3));
    }
    assert.equal(calls.remoteCalls, 0);
    assert.equal(calls.unexpected, 0);
    const full = { files: 1, bytes, modelCalls: calls.unexpected, remoteCalls: calls.remoteCalls };
    console.log(JSON.stringify({ label, ...report, samples: 30, perRead: {
      oldCold: { ...full, checker: 1 }, oldWarm: { ...full, checker: 1 },
      newCold: { ...full, checker: 0 }, newWarm: { ...full, checker: 0, files: 0, bytes: 0 }
    } }));
    assert.ok(times.newWarm[28] <= times.oldWarm[28]);
  }
});

test('#821 缓存命中、可选版本分页与摘要保留一个换行字节', t => {
  const { read, grant } = setup(t);
  const index = read(grant, replay[3].task);
  assert.equal(read(grant, replay[3].task), index);
  assert.deepEqual(query(index, { limit: 1 }), query(index, { limit: 1, version: index.version }));
  assert.equal(query(index, { limit: 1 }).next, 1);
  assert.throws(() => query(index, { version: '' }));
  const fixture = { repo: 'demo', version: 'v1', conflicts: ['a'], missing: [], uncertain: [],
    items: [{ required: true, mode: '改动', key: '镜头' }] };
  const title = '任务知识 demo v1\n总数1 必读1 已列1 未列0 冲突1 缺失0 待核线索0' +
    '\n完整取回 knowledge-index.mjs --json --offset 0 --version v1，按 next 续取；批量 --keys 来源:编号,...';
  const line = '\n必读 改动 镜头';
  const pad = 'a'.repeat(2047 - Buffer.byteLength(title + line));
  fixture.items[0].key += pad;
  assert.equal(summary(fixture), title + line + pad);
  fixture.items[0].key += 'x';
  assert.equal(summary(fixture), title.replace('已列1 未列0', '已列0 未列1'));
});

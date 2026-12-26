// @ts-check
// 验收方在原权限范围内核对来源后传入索引。编号指向同一版证据的条目，禁止复制摘要。
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const positive = n => Number.isSafeInteger(n) && n > 0;
const revision = s => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
const anchors = ['trigger', 'impact', 'correction', 'counterexample', 'boundary'];
const sources = new Map([
  ['engineering', 'verification'], ['environment', 'incident'],
  ['product', 'product-rule'], ['technical', 'decision'],
]);
const advice = {
  test: '优先补稳定复现的回归测试',
  engineering: '复核触发条件与纠正措施',
  environment: '仅核对本次环境，不推广为通用规则',
  product: '回查产品规则原决定',
  technical: '回查技术决定原记录',
};

export function experienceCandidates(record, moduleId) {
  const { repo, version, head, issue, acceptance, facts } = record;
  if (record.verdict !== 'pass' || !revision(head) || !positive(issue) ||
      !positive(acceptance?.ref) || acceptance.head !== head ||
      !['verdict_pass', 'build_pass'].includes(acceptance.type) || !Array.isArray(facts)) return [];
  const result = [];
  for (const fact of facts) {
    if (fact?.observation !== 'confirmed' || fact.module !== moduleId ||
        !sources.has(fact.kind) || sources.get(fact.kind) !== fact.source ||
        fact.state !== 'active' || fact.head !== head || !positive(fact.event) ||
        !revision(fact.cause) || !anchors.every(k => positive(fact[k]))) continue;
    const kind = fact.kind;
    const category = kind === 'engineering' && fact.reproducible === true ? 'test' : kind;
    const scope = [repo.toLowerCase(), moduleId, version];
    // 根因由验收方提供稳定的脱敏标识。事件定位不含投递批次、设备或回执时间。
    const fingerprint = 'experience-' + digest([...scope, kind, fact.cause]).slice(0, 48);
    const evidence = {
      id: digest([...scope, issue, fact.source, fact.event]), issue, head, version,
      event: fact.event, source: fact.source, category,
      acceptance: { type: acceptance.type, ref: acceptance.ref },
      ...Object.fromEntries(anchors.map(k => [k, fact[k]])),
    };
    result.push({ fingerprint, moduleId, kind, evidence });
  }
  return result;
}

export function toExperience(candidate, now) {
  const { fingerprint, moduleId, kind, evidence } = candidate;
  return {
    fingerprint, moduleId, kind, tier: 'proposal', status: 'open', attribution: 'agent',
    note: '由验收方核实来源，代理提炼，仅供独立审核',
    title: '待审经验：' + moduleId, proposal: advice[evidence.category],
    events: [evidence], occurrences: 1, firstSeen: now, lastSeen: now,
  };
}

// 同一事件可以有多个根因。相同根因下定位相同、内容不同的证据交给人核实。
export function combineExperience(base, local) {
  if (!base?.events || !local?.events || base.kind !== local.kind ||
      base.moduleId !== local.moduleId || base.tier !== 'proposal' || local.tier !== 'proposal') return null;
  const events = new Map(base.events.map(e => [e.id, e]));
  for (const event of local.events) {
    const prior = events.get(event.id);
    if (prior) {
      // 同一事实可在恢复后取得新的验收回执，保留首份归属。
      if (!isDeepStrictEqual(prior, { ...event, acceptance: prior.acceptance })) return null;
      continue;
    }
    events.set(event.id, event);
  }
  const all = [...events.values()];
  const category = all.some(e => e.category === 'test') ? 'test' : base.kind;
  // 终态优先。两端各自处理且不一致时不可静默覆盖。
  if (base.status !== 'open' && local.status !== 'open' && base.status !== local.status) return null;
  const chosen = base.status === 'open' ? local : base;
  const { baseRef, ...entry } = chosen;
  return { ...entry, proposal: advice[category], events: all, occurrences: all.length,
    firstSeen: [base.firstSeen, local.firstSeen].sort()[0],
    lastSeen: [base.lastSeen, local.lastSeen].sort()[1] };
}

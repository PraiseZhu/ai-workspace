import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertIndependent, assertRoleAllowed, checkSeatRole, digestRoute, isOpus56, reviewSuffix, verifyCandidate } from '../scripts/lib/seat-check.mjs';

test('模型或 harness 任一相同都拦，真实型号缺失不猜', () => {
  const a = { harness: 'acp', model: 'gemini-4-neon' };
  assert.throws(() => assertIndependent(a, a), /model、harness/);
  assert.throws(() => assertIndependent(a, { ...a, harness: 'pi' }), /model 相同/);
  assert.throws(() => assertIndependent(a, { harness: 'Antigravity', model: 'carbon' }), /harness 相同/);
  assert.throws(() => assertIndependent({}, a), /get_task_digest/);
  assert.throws(() => assertIndependent(a, { harness: 'pi' }), /审查员/);
  assertIndependent(a, { harness: 'codex', model: 'gpt-6.3-astra' });
});

// 历史配对按频数脱敏，只保留两侧实际运行工具、模型。
const neon = { harness: 'acp', model: 'gemini-4-neon' };
const helium = { harness: 'acp', model: 'gemini-helium' };
const astra = { harness: 'codex', model: 'gpt-6.3-astra' };
const sol = { harness: 'codex', model: 'gpt-6.2-sol' };
const opus = { harness: 'claude-code', model: 'claude-opus-5-5' };
const next = { harness: 'cc', model: 'claude-opus-5-6' };

function replay(pairs) {
  const counts = { both: 0, harness: 0, independent: 0 };
  for (const [writer, other, n] of pairs) {
    for (let i = 0; i < n; i++) {
      try {
        assertIndependent(writer, other);
        counts.independent++;
      } catch (error) {
        if (error.message.includes('model、harness 相同')) counts.both++;
        else if (error.message.includes('harness 相同')) counts.harness++;
        else throw error;
      }
    }
  }
  return counts;
}

test('181 次审查，74 双重冲突、9 仅同运行工具、98 放行', () => {
  assert.deepEqual(replay([
    [neon, neon, 70], [astra, astra, 4], [sol, astra, 5], [helium, neon, 3],
    [{ ...opus, harness: 'acp' }, neon, 1], [opus, neon, 47], [astra, neon, 25],
    [neon, astra, 23], [opus, astra, 3],
  ]), { both: 74, harness: 9, independent: 98 });
});

test('27 次派工，4 双重冲突、5 仅同运行工具、18 放行', () => {
  assert.deepEqual(replay([
    [neon, neon, 4], [helium, neon, 5], [astra, neon, 15],
    [neon, next, 1], [helium, next, 1], [astra, next, 1],
  ]), { both: 4, harness: 5, independent: 18 });
  assert.throws(() => assertIndependent(opus, next), /harness 相同/);
});

test('空白或非字符串会话不能作为作者回执', () => {
  for (const session_id of [' ', ' author ', true, {}]) {
    assert.throws(() => digestRoute(JSON.stringify({ ok: true, session_id, current_route: astra }), '作者'), /真实会话/);
  }
});

test('#604 两种作者互换，标准和深审分别以 high、xhigh 为下限，轻审允许合规备用', () => {
  const fallback = { harness: 'pi', model: 'sample/flash', provider_id: 'sample', effort: 'max' };
  for (const [writer, reviewer] of [[neon, astra], [astra, neon]]) {
    assertIndependent(writer, reviewer);
    const suffix = reviewSuffix(writer);
    const actor = { ...reviewer, provider_id: 'fixture', effort: 'high' };
    for (const tier of ['', '-light', '-deep']) {
      const group = 'praise-review' + tier + suffix;
      const routes = [{ id: group, candidates: [actor, fallback].map(r => ({
        agentKind: r.harness, providerId: r.provider_id, model: r.model,
      })) }];
      const verify = route => verifyCandidate(route, group, routes);
      verify(fallback);
      if (tier !== '-light') {
        const named = routeTable => verifyCandidate(fallback, group, routes, { namedReview: true, routeTable });
        named(routes);
        assert.throws(() => named([]), /强审/);
        assert.throws(() => named([{ id: group, candidates: [] }]), /强审/);
        assert.throws(() => named([{ id: group, candidates: routes[0].candidates.slice(0, 1) },
          { id: 'praise-review-light' + suffix, candidates: routes[0].candidates }]), /强审/);
      }
      if (tier === '-deep') assert.throws(() => verify(actor), /排队/);
      else verify(actor);
      verify({ ...actor, effort: 'xhigh' });
      assert.throws(() => verify({ ...actor, effort: undefined }));
      assert.throws(() => verify({ ...actor, provider_id: 'wrong' }));
    }
  }
});

test('#664 四条强审路由只认本组完整候选，点名也要守强度下限', () => {
  const { routes } = JSON.parse(readFileSync(new URL('../../../sync/model-groups.routes.json', import.meta.url)));
  for (const group of ['praise-review', 'praise-review-deep', 'praise-review-agy', 'praise-review-deep-agy']) {
    const actual = { harness: 'pi', provider_id: 'xd', model: 'deepseek/deepseek-v4.1-flash', effort: 'max' };
    for (const namedReview of [false, true]) {
      const verify = changes => verifyCandidate({ ...actual, ...changes }, group, routes, { namedReview });
      verify({});
      for (const changes of [{ model: 'other/flash' }, { provider_id: 'other' }, { harness: 'acp' },
        { effort: group.includes('-deep') ? 'high' : 'medium' }]) {
        assert.throws(() => verify(changes), /强审/);
      }
    }
  }
});

test('#691 统一实际身份判断：Opus 5.6 及别名禁任主控/审查/工作台作者，仅标受限执行可进一步核验隔离', () => {
  const aliases = [
    'claude-opus-5-6',
    'anthropic/claude-opus-5-6',
    'claude-opus-5.6',
    'Claude Opus 5.6',
    'opus-5-6',
    'opus56',
    'claude-opus-5-6-20261225',
    'claude-5-6-opus',
  ];
  for (const model of aliases) {
    assert.equal(isOpus56(model), true, `应识别别名 ${model}`);
    for (const role of ['BUILD', '主控', 'lead', 'director', '导演', '调度', '审查员', 'qc', '终验', '作者', '制作']) {
      const verdict = checkSeatRole({ harness: 'cc', model }, role);
      assert.equal(verdict.restricted, true, `${model}/${role}`);
      assert.equal(verdict.allowController, false, `${model}/${role}`);
      assert.equal(verdict.allowRestrictedExec, true, `${model}/${role}`);
      assert.equal(verdict.allowed, false, `${model}/${role}`);
      assert.throws(() => assertRoleAllowed({ harness: 'cc', model }, role), /Opus 5\.6/);
      assert.throws(
        () => digestRoute(JSON.stringify({ ok: true, session_id: 's1', current_route: { harness: 'cc', model } }), role),
        /Opus 5\.6/,
      );
    }
    const restricted = checkSeatRole({ ok: true, session_id: 's1', current_route: { harness: 'cc', model } }, 'restricted-exec');
    assert.equal(restricted.restricted, true);
    assert.equal(restricted.allowController, false);
    assert.equal(restricted.allowRestrictedExec, true);
    assert.equal(restricted.allowed, true);
    assert.equal(digestRoute(JSON.stringify({ ok: true, session_id: 's1', current_route: { harness: 'cc', model } }), '受限执行').harness, 'cc');
  }

  // 非 5.6 模型保持原分工不受误伤
  for (const safe of ['claude-opus-5-5', 'gpt-6.3-astra', 'gpt-5.6-sol', 'gemini-4-neon', 'meta/muse-ember-1.1']) {
    assert.equal(isOpus56(safe), false, `不应误判 ${safe}`);
    const verdict = checkSeatRole({ harness: 'codex', model: safe }, '主控');
    assert.equal(verdict.restricted, false);
    assert.equal(verdict.allowController, true);
    assert.equal(verdict.allowed, true);
  }

  // 即使审查路由表被篡改塞入 Opus 5.6，verifyCandidate 仍拒绝
  const tampered = [{ id: 'praise-review', candidates: [{ agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-6' }] }];
  assert.throws(
    () => verifyCandidate({ harness: 'cc', provider_id: 'anthropic', model: 'claude-opus-5-6', effort: 'high' }, 'praise-review', tampered),
    /Opus 5\.6/,
  );
});

test('#691 回归：digestRoute 对齐跨机 <device>::<session> 地址与裸会话 id', () => {
  const remoteSession = 'a'.repeat(64) + '::film-01';
  const bareDigest = JSON.stringify({ ok: true, session_id: 'film-01', current_route: neon });
  const fullDigest = JSON.stringify({ ok: true, session_id: remoteSession, current_route: neon });
  assert.deepEqual(digestRoute(bareDigest, '制作', remoteSession), { model: 'gemini-4-neon', harness: 'acp' });
  assert.deepEqual(digestRoute(fullDigest, '制作', remoteSession), { model: 'gemini-4-neon', harness: 'acp' });
  assert.throws(
    () => digestRoute(JSON.stringify({ ok: true, session_id: 'other', current_route: neon }), '制作', remoteSession),
    /真实会话/,
  );
  assert.throws(
    () => digestRoute(JSON.stringify({ ok: true, session_id: 'film-01', current_route: next }), '制作', remoteSession),
    /Opus 5\.6/,
  );
});

import test from 'node:test'
import assert from 'node:assert/strict'
import { DEEP_REVIEW_ROUTE, DEFAULT_REVIEW_ROUTE, LIGHT_REVIEW_ROUTE, classifyReviewRisk } from './review-risk.mjs'

test('SC1：高风险样本各自返回 praise-review-deep 且 classes 含对应风险类', () => {
  const cases = [
    ['sync/sync-fleet.mjs', '发布与合并流程'],
    ['sync/apply-model-groups.mjs', '发布与合并流程'],
    ['skills/pr-merge/scripts/review-packets.mjs', '发布与合并流程'],
    ['src/merge-order.mjs', '发布与合并流程'],
    ['.github/workflows/test.yml', '发布与合并流程'],
    ['publish/redaction-rules.md', '发布与合并流程'],
    ['skills/approve-exec/scripts/lib/app-token.mjs', '安全与权限'],
    ['skills/review-pr/scripts/pr-write-guard.mjs', '安全与权限'],
    ['.gitleaks.toml', '安全与权限'],
    ['docs/canvas-save-format.schema.json', '数据迁移'],
  ]
  for (const [file, expectedClass] of cases) {
    const out = classifyReviewRisk([file])
    assert.equal(out.route, DEEP_REVIEW_ROUTE, `${file} 应判为深审`)
    assert.ok(out.classes.includes(expectedClass), `${file} 应命中「${expectedClass}」，实际：${JSON.stringify(out.classes)}`)
    assert.deepEqual(out.files, [file], `${file} 应出现在命中 files`)
  }
})

test('SC2：普通源码返回 standard，普通文档与测试文件返回 light，空列表保守返回 standard', () => {
  const cases = [
    ['skills/approve-exec/scripts/batch.mjs', 'skills/approve-exec/scripts/lib/issue.mjs', 'skills/open-issue/SKILL.md'],
    ['claude/rules/output-language.md'],
    ['tests/unit/review-packets.test.mjs'],
    [],
  ]
  assert.deepEqual(classifyReviewRisk(cases[0]), { route: DEFAULT_REVIEW_ROUTE, tier: 'standard', classes: [], files: [] })
  assert.deepEqual(classifyReviewRisk(cases[1]), { route: LIGHT_REVIEW_ROUTE, tier: 'light', classes: [], files: [] })
  assert.deepEqual(classifyReviewRisk(cases[2]), { route: LIGHT_REVIEW_ROUTE, tier: 'light', classes: [], files: [] })
  assert.deepEqual(classifyReviewRisk(cases[3]), { route: DEFAULT_REVIEW_ROUTE, tier: 'standard', classes: [], files: [] })
})

test('SC1：静态配置仅在有变更行数且不超过 30 行时进入 light，混合源码或超过上限回到 standard', () => {
  assert.equal(classifyReviewRisk([{ filename: 'config-data/settings.yml', additions: 12, deletions: 3 }]).tier, 'light')
  assert.equal(classifyReviewRisk([{ filename: 'config-data/settings.yml', changes: 31 }]).tier, 'standard')
  assert.equal(classifyReviewRisk(['config-data/settings.yml']).tier, 'standard')
  assert.equal(classifyReviewRisk([{ filename: 'config-data/settings.yml', changes: 2 }, { filename: 'src/index.mjs', changes: 1 }]).tier, 'standard')
  assert.equal(classifyReviewRisk([
    { filename: 'config-data/one.yml', changes: 20 },
    { filename: 'config-data/two.yml', changes: 11 },
  ]).tier, 'standard')
  assert.equal(classifyReviewRisk([{ filename: 'package.json', changes: 2 }]).tier, 'standard')
  for (const file of ['config-data/loader.mjs', 'config-data/SKILL.md', 'static-config/init.sh', 'config-data/Cargo.toml', 'config-data/Dockerfile', 'config-data/hooks/pre-commit.yml', 'tests/foo/SKILL.md']) {
    assert.equal(classifyReviewRisk([{ filename: file, changes: 5 }]).tier, 'standard', `${file} 不得降为轻审`)
  }
  // 同路径重复记录保留较大变更行数，防止较小行数覆盖较大行数导致误降轻审
  assert.equal(classifyReviewRisk([
    { filename: 'config-data/settings.yml', changes: 5 },
    { filename: 'config-data/settings.yml', changes: 35 },
  ]).tier, 'standard')
  assert.equal(classifyReviewRisk([
    { filename: 'config-data/settings.yml', changes: 35 },
    { filename: 'config-data/settings.yml', changes: 5 },
  ]).tier, 'standard')
})

test('边界：SKILL.md 例外与 publish/ 例外、测试目录排除、路径归一化与去重排序', () => {
  // 高风险目录下的 SKILL.md 计入风险
  const mergeSkill = classifyReviewRisk(['skills/pr-merge/SKILL.md'])
  assert.equal(mergeSkill.route, DEEP_REVIEW_ROUTE)
  assert.deepEqual(mergeSkill.classes, ['发布与合并流程'])
  assert.deepEqual(mergeSkill.files, ['skills/pr-merge/SKILL.md'])

  // 嵌套 publish/ 下的 .md 计入风险
  const nestedPublish = classifyReviewRisk(['packages/app/publish/notes.md'])
  assert.equal(nestedPublish.route, DEEP_REVIEW_ROUTE)
  assert.deepEqual(nestedPublish.classes, ['发布与合并流程'])

  // 含高风险关键词的 .md 保留深审下限，普通目录文档进轻审
  assert.equal(classifyReviewRisk(['docs/token-guide.md']).route, DEEP_REVIEW_ROUTE)
  assert.equal(classifyReviewRisk(['docs/sync/README.md']).route, LIGHT_REVIEW_ROUTE)

  // sops 文件计入安全与权限
  const sops = classifyReviewRisk(['config/prod.sops.yaml'])
  assert.equal(sops.route, DEEP_REVIEW_ROUTE)
  assert.deepEqual(sops.classes, ['安全与权限'])

  // 测试文件逐个核对，避免一个高风险样本掩盖另一个样本的误降
  for (const file of [
    'tools/praise-merge/tests/merge-order.test.mjs',
    'tools/lethe/test/deploy-fleet.test.mjs',
    'skills/approve-exec/scripts/__tests__/app-token.mjs',
    'scripts/test_secret_scan.py',
    'scripts/vault_test.py',
  ]) {
    assert.equal(classifyReviewRisk([file]).route, DEEP_REVIEW_ROUTE, `${file} 应保留高风险下限`)
  }
  assert.equal(classifyReviewRisk(['src/auth.spec.ts']).route, LIGHT_REVIEW_ROUTE)

  // 非数组输入报错，不静默降档
  assert.throws(() => classifyReviewRisk(null), TypeError)

  // 多类命中去重、排序，兼容 ./ 与反斜杠
  const multi = classifyReviewRisk(['./sync/sync-fleet.mjs', 'sync\\sync-fleet.mjs', '.gitleaks.toml', 'db/migrations/001.sql'])
  assert.equal(multi.route, DEEP_REVIEW_ROUTE)
  assert.deepEqual(multi.classes, ['安全与权限', '数据迁移', '发布与合并流程'])
  assert.deepEqual(multi.files, ['.gitleaks.toml', 'db/migrations/001.sql', 'sync/sync-fleet.mjs'])
})

test('#314 复审 P2：高风险目录段（含 deploy-live/SKILL.md）与 .key/.pem/id_rsa 密钥文件均命中深审', () => {
  const cases = [
    ['skills/deploy-live/SKILL.md', '发布与合并流程'],
    ['deploy/run.sh', '发布与合并流程'],
    ['scripts/deploy/push.mjs', '发布与合并流程'],
    ['release/build.mjs', '发布与合并流程'],
    ['secrets/db-password.txt', '安全与权限'],
    ['vault/prod-notes.txt', '安全与权限'],
    ['keychain/get.mjs', '安全与权限'],
    ['tokens/refresh.mjs', '安全与权限'],
    ['credentials/load.mjs', '安全与权限'],
    ['permissions/check.mjs', '安全与权限'],
    ['config/server.key', '安全与权限'],
    ['certs/ca.pem', '安全与权限'],
    ['deploy/id_rsa', '安全与权限'],
    ['deploy/id_ed25519', '安全与权限'],
    ['schema/v2.json', '数据迁移'],
    ['migration/001.sql', '数据迁移'],
  ]
  for (const [file, expectedClass] of cases) {
    const out = classifyReviewRisk([file])
    assert.equal(out.route, DEEP_REVIEW_ROUTE, `${file} 应判为深审`)
    assert.ok(out.classes.includes(expectedClass), `${file} 应命中「${expectedClass}」，实际：${JSON.stringify(out.classes)}`)
    assert.deepEqual(out.files, [file])
  }

  // 高风险目录下的 .md 保留深审下限
  assert.equal(classifyReviewRisk(['docs/deploy-guide.md', 'secrets/README.md', 'deploy/notes.md']).route, DEEP_REVIEW_ROUTE)
})

// 按 PR 实际改动的文件列表判断审查路由下限（praise-review / praise-review-deep）。
// 纯函数，无外部 I/O；规则表集中维护在本文件，供 review-packets.mjs 调用。
import { basename } from 'node:path'
import { TEST_GLOBS, matchGlob } from '../../approve-exec/scripts/lib/pr-checks.mjs'

export const DEFAULT_REVIEW_ROUTE = 'praise-review'
export const LIGHT_REVIEW_ROUTE = 'praise-review-light'
export const DEEP_REVIEW_ROUTE = 'praise-review-deep'
export const LIGHT_REVIEW_MAX_CHANGES = 30

const EXTRA_TEST_GLOBS = ['**/tests/**', '**/test/**', '**/*.spec.*', '**/test_*.py', '**/*_test.py']
const TEST_PATTERNS = [...TEST_GLOBS, ...EXTRA_TEST_GLOBS].map((g) => g.toLowerCase())
const STATIC_CONFIG_GLOBS = [
  '.editorconfig',
  '.gitattributes',
  '.gitignore',
  'config-data/**/*.cfg',
  'config-data/**/*.conf',
  'config-data/**/*.ini',
  'config-data/**/*.json',
  'config-data/**/*.properties',
  'config-data/**/*.xml',
  'config-data/**/*.yaml',
  'config-data/**/*.yml',
  'static-config/**/*.cfg',
  'static-config/**/*.conf',
  'static-config/**/*.ini',
  'static-config/**/*.json',
  'static-config/**/*.properties',
  'static-config/**/*.xml',
  'static-config/**/*.yaml',
  'static-config/**/*.yml',
  '**/config-data/**/*.cfg',
  '**/config-data/**/*.conf',
  '**/config-data/**/*.ini',
  '**/config-data/**/*.json',
  '**/config-data/**/*.properties',
  '**/config-data/**/*.xml',
  '**/config-data/**/*.yaml',
  '**/config-data/**/*.yml',
  '**/static-config/**/*.cfg',
  '**/static-config/**/*.conf',
  '**/static-config/**/*.ini',
  '**/static-config/**/*.json',
  '**/static-config/**/*.properties',
  '**/static-config/**/*.xml',
  '**/static-config/**/*.yaml',
  '**/static-config/**/*.yml',
]
const EXECUTABLE_CONFIG_GLOBS = [
  '**/package.json',
  '**/package-lock.json',
  '**/npm-shrinkwrap.json',
  '**/yarn.lock',
  '**/pnpm-lock.yaml',
  '**/pyproject.toml',
  '**/cargo.toml',
  '**/cargo.lock',
  '**/docker-compose*.yml',
  '**/docker-compose*.yaml',
  '**/dockerfile*',
  '.github/**',
  'claude/**/*.json',
  'claude/**/*.toml',
  'claude/**/*.yml',
  'claude/**/*.yaml',
  'claude/**/*.ini',
  'claude/**/*.conf',
  'claude/**/*.cfg',
  'gemini/**/*.json',
  'gemini/**/*.toml',
  'gemini/**/*.yml',
  'gemini/**/*.yaml',
  'gemini/**/*.ini',
  'gemini/**/*.conf',
  'gemini/**/*.cfg',
  '**/config/**',
  '**/*settings*.json',
  '**/*hook*',
  '**/*hook*/**',
]

export const REVIEW_RISK_RULES = [
  {
    name: '安全与权限',
    globs: [
      '.gitleaks.toml',
      '**/.gitleaks.toml',
      '**/*.sops.*',
      '**/*.key',
      '**/*.pem',
      '**/*.p12',
      '**/*.pfx',
      '**/*.jks',
      '**/id_rsa',
      '**/id_rsa.*',
      '**/id_ed25519',
      '**/id_ed25519.*',
      '**/*token*',
      '**/*token*/**',
      '**/*secret*',
      '**/*secret*/**',
      '**/*credential*',
      '**/*credential*/**',
      '**/*vault*',
      '**/*vault*/**',
      '**/*write-guard*',
      '**/*write-guard*/**',
      '**/*write_guard*',
      '**/*write_guard*/**',
      '**/*permission*',
      '**/*permission*/**',
      '**/*keychain*',
      '**/*keychain*/**',
      '**/auth/**',
      '**/*-key.*',
      '**/*_key.*',
      '**/*apikey*',
      '**/*api-key*',
      '**/*api_key*',
    ],
  },
  {
    name: '数据迁移',
    globs: [
      '**/*schema*',
      '**/*schema*/**',
      '**/*migration*',
      '**/*migration*/**',
      '**/*migrate*',
      '**/*migrate*/**',
      '**/*save-format*',
      '**/*save_format*',
      '**/migrations/**',
    ],
  },
  {
    name: '发布与合并流程',
    globs: [
      'sync/**',
      '.github/workflows/**',
      'publish/**',
      '**/publish/**',
      '**/pr-merge/**',
      '**/praise-merge/**',
      '**/*merge*',
      '**/*merge*/**',
      '**/*deploy*',
      '**/*deploy*/**',
      '**/*release*',
      '**/*release*/**',
      '**/*redact*',
      '**/*redact*/**',
    ],
  },
]

const NORMALIZED_RULES = REVIEW_RISK_RULES.map((rule) => ({
  name: rule.name,
  globs: rule.globs.map((g) => g.toLowerCase()),
}))

function normalizePath(raw) {
  return String(raw ?? '').replace(/\\/g, '/').replace(/^\.\//, '')
}

function isTestFile(lowerPath) {
  return TEST_PATTERNS.some((glob) => matchGlob(lowerPath, glob))
}

function isPublishFile(lowerPath) {
  return matchGlob(lowerPath, 'publish/**') || matchGlob(lowerPath, '**/publish/**')
}

function normalizeFileRecord(raw) {
  if (typeof raw === 'string') return { filename: normalizePath(raw), changes: null }
  if (!raw || typeof raw !== 'object') return { filename: '', changes: null }
  const filename = normalizePath(raw.filename ?? raw.path ?? '')
  const changes = Number.isInteger(raw.changes)
    ? raw.changes
    : (Number.isInteger(raw.additions) && Number.isInteger(raw.deletions) ? raw.additions + raw.deletions : null)
  return { filename, changes }
}

function isStaticConfig(lowerPath) {
  if (EXECUTABLE_CONFIG_GLOBS.some((glob) => matchGlob(lowerPath, glob))) return false
  return STATIC_CONFIG_GLOBS.some((glob) => matchGlob(lowerPath, glob))
}

function isLightEligible(lowerPath, changes) {
  const isSkillMd = basename(lowerPath).toLowerCase() === 'skill.md'
  if (isSkillMd) return false
  if (EXECUTABLE_CONFIG_GLOBS.some((glob) => matchGlob(lowerPath, glob))) return false
  if (isTestFile(lowerPath)) return true
  if (lowerPath.endsWith('.md') && !isSkillMd && !isPublishFile(lowerPath)) return true
  return isStaticConfig(lowerPath) && Number.isInteger(changes) && changes >= 0 && changes <= LIGHT_REVIEW_MAX_CHANGES
}

export function classifyReviewRisk(files = []) {
  if (!Array.isArray(files)) throw new TypeError('files 必须是数组')
  const records = files.map(normalizeFileRecord).filter(({ filename }) => filename)
  const unique = new Map()
  for (const record of records) {
    const old = unique.get(record.filename)
    if (!old || (record.changes ?? -1) > (old.changes ?? -1)) unique.set(record.filename, record)
  }
  const uniqueFiles = [...unique.values()].sort((a, b) => a.filename.localeCompare(b.filename))
  const matchedClasses = new Set()
  const matchedFiles = []
  let lightEligible = uniqueFiles.length > 0
  let staticConfigChanges = 0

  for (const { filename: file, changes } of uniqueFiles) {
    const lower = file.toLowerCase()
    const isSkillMd = basename(file).toLowerCase() === 'skill.md'
    if (!isLightEligible(lower, changes)) lightEligible = false
    if (isStaticConfig(lower)) staticConfigChanges += Number.isInteger(changes) ? changes : LIGHT_REVIEW_MAX_CHANGES + 1
    // Risk classes are checked before the test-file early return so sync/** and
    // other protected test paths can never be lowered to light.
    let hit = false
    for (const rule of NORMALIZED_RULES) {
      if (rule.globs.some((glob) => matchGlob(lower, glob))) {
        matchedClasses.add(rule.name)
        hit = true
      }
    }
    if (hit) matchedFiles.push(file)
    if (isTestFile(lower)) continue
    if (lower.endsWith('.md') && !isSkillMd && !isPublishFile(lower)) continue
  }

  const classes = REVIEW_RISK_RULES.map((r) => r.name).filter((name) => matchedClasses.has(name))
  if (staticConfigChanges > LIGHT_REVIEW_MAX_CHANGES) lightEligible = false
  const tier = classes.length > 0 ? 'deep' : (lightEligible ? 'light' : 'standard')
  const route = tier === 'deep' ? DEEP_REVIEW_ROUTE : (tier === 'light' ? LIGHT_REVIEW_ROUTE : DEFAULT_REVIEW_ROUTE)
  return { route, tier, classes, files: matchedFiles }
}

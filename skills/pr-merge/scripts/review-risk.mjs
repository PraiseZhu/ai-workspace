// 按 PR 实际改动的文件列表判断审查路由下限（praise-review / praise-review-deep）。
// 纯函数，无外部 I/O；规则表集中维护在本文件，供 review-packets.mjs 调用。
import { basename } from 'node:path'
import { TEST_GLOBS, matchGlob } from '../../approve-exec/scripts/lib/pr-checks.mjs'

export const DEFAULT_REVIEW_ROUTE = 'praise-review'
export const DEEP_REVIEW_ROUTE = 'praise-review-deep'

const EXTRA_TEST_GLOBS = ['**/tests/**', '**/test/**', '**/*.spec.*', '**/test_*.py', '**/*_test.py']
const TEST_PATTERNS = [...TEST_GLOBS, ...EXTRA_TEST_GLOBS].map((g) => g.toLowerCase())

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

export function classifyReviewRisk(files = []) {
  if (!Array.isArray(files)) throw new TypeError('files 必须是数组')
  const uniqueFiles = [...new Set(files.map(normalizePath).filter(Boolean))].sort()
  const matchedClasses = new Set()
  const matchedFiles = []

  for (const file of uniqueFiles) {
    const lower = file.toLowerCase()
    if (isTestFile(lower)) continue
    const isSkillMd = basename(file) === 'SKILL.md'
    if (lower.endsWith('.md') && !isSkillMd && !isPublishFile(lower)) continue

    let hit = false
    for (const rule of NORMALIZED_RULES) {
      if (rule.globs.some((glob) => matchGlob(lower, glob))) {
        matchedClasses.add(rule.name)
        hit = true
      }
    }
    if (hit) matchedFiles.push(file)
  }

  const classes = REVIEW_RISK_RULES.map((r) => r.name).filter((name) => matchedClasses.has(name))
  const route = classes.length > 0 ? DEEP_REVIEW_ROUTE : DEFAULT_REVIEW_ROUTE
  return { route, classes, files: matchedFiles }
}

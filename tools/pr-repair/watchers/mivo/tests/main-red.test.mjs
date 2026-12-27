import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runMainRedCheck, applyQuietSuppressed, saveState, emptyState } from '../bin/mivo-main-red.mjs'

function patrol(t) {
  const home = mkdtempSync(join(tmpdir(), 'patrol-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = {
    MIVO_WATCHER_HOME: home, MIVO_MAIN_RED_BUILD_SESSION: 'receiver',
    MIVO_MAIN_RED_REPO: 'org/plugin', MIVO_MAIN_RED_NIGHTLY_WORKFLOW: 'night.yml',
    MIVO_MAIN_RED_QUIET_HOURS: '23:00-07:00', MIVO_MAIN_RED_TZ: 'UTC', GH_BIN: 'fake',
  }
  const run = { id: 12, run_attempt: 1, event: 'push', head_branch: 'main', head_sha: 'a'.repeat(40),
    status: 'completed', conclusion: 'failure' }
  const runner = (bin, [cmd, endpoint]) => {
    assert.equal(bin, 'fake')
    assert.equal(cmd, 'api')
    if (endpoint.includes('/jobs?')) return '{"jobs":[]}'
    const nightly = endpoint.includes('/night.yml/')
    return JSON.stringify({ workflow_runs: [{ ...run, id: 99, head_branch: 'other' },
      { ...run, ...(nightly ? { event: 'schedule', id: 14 } : {}) }] })
  }
  return { run, check: hour => runMainRedCheck({ env, runner, now: new Date('2026-01-02T' + hour + ':00:00Z') }) }
}

test('静默期主线和夜间自愈，窗外清理两条旧记录，不补报', t => {
  const { run, check } = patrol(t)
  const quiet = check('01')
  assert.deepEqual(quiet.alerts, [])
  assert.deepEqual(quiet.suppressedAlerts.map(a => a.runId), [12, 14])
  saveState(quiet.statePath, applyQuietSuppressed(emptyState(), quiet.suppressedAlerts))
  assert.deepEqual(check('08').alerts.map(a => a.deferredFromQuiet), [true, true])
  run.conclusion = 'success'
  run.run_attempt++
  const recovered = check('08')
  assert.deepEqual(recovered.alerts, [])
  assert.deepEqual(recovered.quietPendingClear, ['checks:red:12:1', 'nightly:red:14:1'])
})

test('缺少尝试号不猜第一轮，也不清掉未确认的静默事件', t => {
  const { run, check } = patrol(t)
  const quiet = check('01')
  saveState(quiet.statePath, applyQuietSuppressed(emptyState(), quiet.suppressedAlerts))
  delete run.run_attempt
  const unknown = check('08')
  assert.deepEqual(unknown.alerts, [])
  assert.deepEqual(unknown.quietPendingClear, [])
  assert.deepEqual(unknown.errors.map(e => e.status), ['unknown', 'unknown'])
})

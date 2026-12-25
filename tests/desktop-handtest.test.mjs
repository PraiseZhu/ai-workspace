import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
const standard = read('global-rules/testing-standard.md').split('## 五、电脑操控手测')[1]
const handtest = read('skills/orca-fanout/references/handtest-mac.md')

test('真机准备、交接、代测与手测都要求执行第五节', () => {
  const operations = read('skills/approve-exec/references/operations.md')
  for (const section of [
    operations.split('### 提前准备真机测试')[1].trimStart().split('\n\n')[0],
    operations.split('**非界面档真机')[1].split('\n')[0],
    read('skills/approve-exec/references/owner-protocol.md').split('**真机项验证与代测**')[1].split('\n')[0],
    read('skills/orca-fanout/SKILL.md').split('实机手测类（tester）')[1].split('\n')[0],
    handtest,
    read('global-rules/real-device-check.md').split('## 第 4 步')[1].split('\n##')[0],
  ]) assert.match(section, /global-rules\/testing-standard\.md.第五节/)
})

test('状态证据必须有效且同窗同态，不能凭送达或过期引用通过', () => {
  for (const term of ['cindy_computer', 'status', 'check_permissions', 'prompt=false', 'pid', 'window_id',
    'run_steps', '1–8', 'observe', '安全单步', '跨窗', '分支', '中途验收', 'ok', 'unknown',
    'unverified_steps', '不得报成功或盲重试', '复用有效动作读回', '取新树']) {
    assert.ok(standard.includes(term), term)
  }
  const capture = read('global-rules/real-device-check.md')
  assert.match(capture, /截图和结构.*同窗同态/)
  assert.match(capture, /只展示脱敏后的目标区域/)
  assert.match(capture, /复用有效动作读回/)
  assert.match(capture, /截图或窗口变化.*取新树/)
})

test('按夹具和终态分配动作，不能替代手势或放松桌面护栏', () => {
  assert.match(handtest, /同窗.*drag.*middle.*scroll/)
  assert.match(handtest, /节点坐标.*滚动偏移/)
  assert.match(handtest, /捏合.*跨窗拖文件.*人工/)
  assert.doesNotMatch(handtest, /每次操作后补拍|电脑操控工具没有这些输入|纯手势拖拽类直接/)
  for (const term of ['idleSeconds >= 1800', '不是用户所在电脑', '同一块屏幕一次只派一个手测',
    '15 分钟', '不退出、不重启 Cindy', '禁止代点系统授权', '不发起计费生成']) {
    assert.ok(standard.includes(term), term)
  }
})

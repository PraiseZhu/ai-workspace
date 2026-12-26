import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const standingFiles = new Set(['film-cast/SKILL.md', 'film-cast/references/prompts.md', 'film-board/SKILL.md'])

for (const file of ['film-cast/SKILL.md', 'film-cast/references/prompts.md', 'film-cast/README.md',
  'film-board/SKILL.md', 'film-board/references/board.md']) {
  test('SC4 出图通道 ' + file, () => {
    const doc = readFileSync(new URL('../../' + file, import.meta.url), 'utf8')
    for (const sentence of [
      '出图前先读片子画风套装和 midjourney、mivo 技能。',
      '没有套装先按 midjourney「建一套风格套装」请用户挑选。',
      '方向图、锁定图优先用 Mivo MJ v9，只用数字风格码。',
      'Mivo 报错或离不开图片风格参考时，出 Iris 网页配方。',
      '锁定后补视角走 Mivo 改图。',
      '禁用自动选模型入口，禁止自动换模型。',
      '逐张按回执记录实际模型、版本和通道。',
    ]) assert.ok(doc.includes(sentence), sentence)
    if (standingFiles.has(file)) {
      assert.ok(doc.includes('网页提交和上传图片须用户当次授权，或按片授权核对通过（`vs.mjs standing check`）。'), file)
      assert.equal(doc.includes('网页提交和上传图片都要用户当次授权。'), false, file)
    }
  })
}

test('SC6 出图通道区分技术修复和本人授权', () => {
  const doc = readFileSync(new URL('../references/prompts.md', import.meta.url), 'utf8')
  const section = doc.split(/^## 出图通道\s*$/m)[1]?.split(/^#{1,2} /m)[0]
  assert.ok(section, '缺少出图通道一节')
  for (const sentence of [
    '预检或出图计划判停时，先分三类：参数不兼容、证据缺失、缺授权。',
    '参数不兼容或证据缺失，由主控先查重，有修复单就并入，没有就开单。',
    '修好后用原输入复验，复验通过前保持停止，不转成用户选择，不默认放行。',
    '缺授权只指按片授权外的新平台、新外传对象或素材、超额，此时才按改范围签字或请本人授权。',
  ]) assert.ok(section.includes(sentence), sentence)
  assert.equal(section.includes('只有缺网页提交、外传或付费授权时，才请本人当次授权。'), false)
})

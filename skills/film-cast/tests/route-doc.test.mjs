import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

for (const file of ['film-cast/SKILL.md', 'film-cast/references/prompts.md', 'film-cast/README.md',
  'film-board/SKILL.md', 'film-board/references/board.md']) {
  test('SC4 出图通道 ' + file, () => {
    const doc = readFileSync(new URL('../../' + file, import.meta.url), 'utf8')
    for (const sentence of [
      '出图前先读片子画风套装和 midjourney、mivo 技能。',
      '没有套装先按 midjourney「建一套风格套装」请用户挑选。',
      '方向图、锁定图优先用 Mivo MJ v9，只用数字风格码。',
      'Mivo 报错或离不开图片风格参考时，出 Iris 网页配方。',
      '网页提交和上传图片都要用户当次授权。',
      '锁定后补视角走 Mivo 改图。',
      '禁用自动选模型入口，禁止自动换模型。',
      '逐张按回执记录实际模型、版本和通道。',
    ]) assert.ok(doc.includes(sentence), sentence)
  })
}

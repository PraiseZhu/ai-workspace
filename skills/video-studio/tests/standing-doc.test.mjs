import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const readDoc = (rel) => readFileSync(join(REPO_ROOT, rel), 'utf8');

test('SC3 skills/midjourney/SKILL.md 认按片授权、移除只认当次要求旧句并保留安全红线', () => {
  const doc = readDoc('skills/midjourney/SKILL.md');

  for (const must of [
    '仅在用户当次要求，或视频主控出示 `vs.mjs standing check` 通过时，才用 `ego-browser` 操作已登录的网页。',
    '单独核对本次代点授权（用户当次要求，或视频主控出示 `vs.mjs standing check` 通过）',
    '#### 5b. 网页代点（用户当次要求或视频主控出示 `vs.mjs standing check` 通过时使用）',
    '仅在用户当次要求，或视频主控出示 `vs.mjs standing check` 通过时，使用第 4 步返回的完整成功配方。',
    '每一步都只在用户当次要求，或视频主控出示 `vs.mjs standing check` 通过时才出图，一次一单',
    '用户当次要求或视频主控出示 `vs.mjs standing check` 通过时代点只提交一单',
    '伙伴和定时任务永不出图',
    '一次请求最多提交一单',
    '接单或结果不明时不重试',
  ]) {
    assert.ok(doc.includes(must), `skills/midjourney/SKILL.md 缺少「${must}」`);
  }

  for (const forbidden of [
    '仅在用户本次明确要求网页代点时',
    '仅用户当次明确要求时使用',
    '用户当次明确要求网页代点时',
    '提交需要当次授权',
    '仅在用户当次要求时执行',
    '每一步都只在用户当次要求时才出图',
    '出图只在用户当次要求时、一次一单',
  ]) {
    assert.equal(doc.includes(forbidden), false, `skills/midjourney/SKILL.md 不应再包含旧句「${forbidden}」`);
  }
});

test('SC3 skills/mivo/SKILL.md reserve 授权核对认按片授权，持久防重与未知受理只查原单照旧', () => {
  const doc = readDoc('skills/mivo/SKILL.md');

  for (const must of [
    '先核对用户当次授权或视频主控出示的按片授权核对通过（`vs.mjs standing check`）与持久防重记录。',
    '未知受理只查原单',
    '网页代点同样认用户当次要求或按片授权核对通过',
    '禁止自动换插件、换模、重投',
  ]) {
    assert.ok(doc.includes(must), `skills/mivo/SKILL.md 缺少「${must}」`);
  }

  for (const forbidden of [
    '先核对用户当次授权与持久防重记录。',
    '代点另审。',
  ]) {
    assert.equal(doc.includes(forbidden), false, `skills/mivo/SKILL.md 不应再包含旧句「${forbidden}」`);
  }
});

test('SC3 skills/video-studio/SKILL.md 导演 lead 写明按片授权与伙伴定时任务永不出图', () => {
  const doc = readDoc('skills/video-studio/SKILL.md');
  const lead = doc.split('\n### 导演 lead\n')[1]?.split('\n### 执行会话\n')[0] ?? '';
  assert.ok(lead.length > 0, 'skills/video-studio/SKILL.md 缺少「### 导演 lead」');

  for (const must of [
    'standing check\\|record\\|revoke',
  ]) {
    assert.ok(doc.includes(must), `skills/video-studio/SKILL.md 缺少命令表项「${must}」`);
  }

  for (const must of [
    '按片授权',
    'vs.mjs standing record --film <目录> --intent <意图编号>',
    'vs.mjs standing check --film <目录> --channel <mivo|mj-web> --assets <文件…> --tasks <次数>',
    '核对通过（退出码 `0`）由主控自主执行，不再逐单问本人、不向 BUILD 转批',
    '按 `[视频] 改范围签字 <片子代号>` 走',
    '伙伴和定时任务永不出图',
  ]) {
    assert.ok(lead.includes(must), `skills/video-studio/SKILL.md「导演 lead」缺少「${must}」`);
  }
});

test('SC3 film-cast 与 film-board 出图通道句子认按片授权，旧句不在', () => {
  const expectedLine = '网页提交和上传图片须用户当次授权，或按片授权核对通过（`vs.mjs standing check`）。';
  const oldLine = '网页提交和上传图片都要用户当次授权。';

  for (const file of ['skills/film-cast/SKILL.md', 'skills/film-cast/references/prompts.md', 'skills/film-board/SKILL.md']) {
    const doc = readDoc(file);
    assert.ok(doc.includes(expectedLine), `${file} 缺少「${expectedLine}」`);
    assert.equal(doc.includes(oldLine), false, `${file} 不应再包含旧句「${oldLine}」`);
  }

  const prompts = readDoc('skills/film-cast/references/prompts.md');
  assert.ok(
    prompts.includes('缺授权只指按片授权外的新平台、新外传对象或素材、超额，此时才按改范围签字或请本人授权。'),
    'prompts.md 缺少按片授权口径下的缺授权定义',
  );
  assert.equal(
    prompts.includes('只有缺网页提交、外传或付费授权时，才请本人当次授权。'),
    false,
    'prompts.md 不应再包含旧句「只有缺网页提交、外传或付费授权时，才请本人当次授权。」',
  );
});

test('P2-8 网页和 Mivo 的按片授权不含视频', () => {
  const mj = readDoc('skills/midjourney/SKILL.md');
  const reserve = readDoc('skills/mivo/SKILL.md').split('\n').find(line => line.startsWith('3. reserve'));
  assert.equal(mj.includes('### 5. 出图与出视频（用户当次要求或视频主控出示'), false);
  assert.ok(mj.includes('按片授权仅适用于出图和网页图片编辑，出视频须有用户当次授权'));
  assert.ok(reserve.includes('按片授权仅适用于出图和网页图片编辑，图生视频等视频操作须有用户当次授权'));
});

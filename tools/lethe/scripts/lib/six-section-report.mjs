// 自动化给人看的结论：干活 / 失败 / 要拍板 → 固定六段中文 + 可选技术证据。
// 空转（跟上轮一样、没动）→ 一行人话，不要六段、不要沉默。
// 横幅可短；六段标题、顺序、缺一不可。

export const SIX_HEADINGS = [
  '本次任务是什么',
  '任务范围是什么',
  '具体怎么做的',
  '执行的结果是什么',
  '还需要我决策什么',
  '下一步建议是什么',
];

export function renderSixSection({
  banner,
  task,
  scope,
  how,
  result,
  decision = '无',
  next,
  evidence,
}) {
  const body = [];
  if (banner != null && String(banner).trim()) {
    body.push(String(banner).trim(), '');
  }
  const pairs = [
    [SIX_HEADINGS[0], task],
    [SIX_HEADINGS[1], scope],
    [SIX_HEADINGS[2], how],
    [SIX_HEADINGS[3], result],
    [SIX_HEADINGS[4], String(decision ?? '').trim() || '无'],
    [SIX_HEADINGS[5], next],
  ];
  for (const [heading, value] of pairs) {
    if (body.length) body.push('');
    body.push(`## ${heading}`, String(value ?? '').trim() || '（缺）');
  }
  if (evidence != null && String(evidence).trim()) {
    body.push('', '## 技术证据', String(evidence).trim());
  }
  return `${body.join('\n')}\n`;
}

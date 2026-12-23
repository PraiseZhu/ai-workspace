const escape = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

export function sheet(labels, bytes) {
  const cols = Math.ceil(Math.sqrt(labels.length))
  const width = cols * 360
  const height = Math.ceil(labels.length / cols) * 480
  const cells = labels.map((label, i) => {
    const title = (i ? i + ' · ' : '锁定 · ') + escape(label)
    return '<g transform="translate(' + (i % cols * 360) + ' ' + (Math.floor(i / cols) * 480) + ')">' +
      '<image x="8" y="8" width="344" height="420" href="data:image/png;base64,' +
      bytes[i].toString('base64') + '"/><text x="180" y="458" text-anchor="middle" font-size="18">' +
      title + '</text></g>'
  })
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + width + ' ' + height +
    '"><rect width="100%" height="100%" fill="white"/>' + cells.join('') + '</svg>'
}

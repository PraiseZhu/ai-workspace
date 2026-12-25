// 只核对元数据。scope 来自订单，回读来自私有接收器，均不能由下载链接代替。
export const objectId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);
export const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const positive = n => Number.isSafeInteger(n) && n > 0;
const binding = ['orderId', 'owner', 'connection', 'instance', 'capability', 'usage', 'version'];
const privateCloud = item => item?.private === true && item.location === 'cloud';
const failure = reason => ({ ok:false, refs:[], usage:null, blocked:[reason] });
const only = (value, keys) => Object.keys(value).every(key => keys.includes(key));
const storedFields = ['ref','owner','private','location','bytes','sha256'];
const receiptFields = [...binding,...storedFields,'service','entry','index','expiresAt','readback'];

export function manifestError(orderId, scope) {
  if (!objectId(orderId) || orderId !== scope?.orderId || !positive(scope.version) ||
      ![scope.owner, scope.connection, scope.instance, scope.capability].every(objectId) ||
      !/^mivo\.(video|image)\.[a-z0-9][a-z0-9.-]*$/.test(scope.capability) ||
      !['pilot','candidate','delivery'].includes(scope.usage) ||
      !only(scope, [...binding,'items']) || !Array.isArray(scope.items) || !scope.items.length) return 'INVALID_SCOPE';

  const expected = new Map();
  for (const item of scope.items) {
    if (!positive(item?.index) || item.index > scope.items.length || expected.has(item.index) ||
        !positive(item.bytes) || !digest(item.sha256) || !only(item,['index','bytes','sha256'])) return 'INVALID_MANIFEST';
    expected.set(item.index, item);
  }
  return null;
}

export function checkReceipt({ orderId, scope, receipts, now = Date.now() } = {}) {
  const error = manifestError(orderId, scope);
  if (error) return failure(error);
  if (!Array.isArray(receipts) || !Number.isSafeInteger(now) || now < 0) return failure('INVALID_INPUT');
  const expected = new Map(scope.items.map(item => [item.index,item]));
  const found = new Map();
  const objects = new Set();
  for (const item of receipts) {
    const target = expected.get(item?.index);
    if (!target || found.has(item.index) || objects.has(item.ref)) return failure('UNEXPECTED_ITEM');
    const stored = item.readback;
    if (!binding.every(key => item[key] === scope[key]) || item.service !== 'mivo' ||
        item.entry !== 'official' || !privateCloud(item) || !privateCloud(stored) ||
        !only(item, receiptFields) || !only(stored, storedFields) || !objectId(item.ref) || !positive(item.expiresAt) ||
        item.sha256 !== target.sha256 || item.bytes !== target.bytes ||
        !['ref','owner','bytes','sha256'].every(key => stored[key] === item[key]))
      return failure('RECEIPT_MISMATCH:' + item.index);
    objects.add(item.ref);
    found.set(item.index, item);
  }
  const refs = [];
  const blocked = [];
  for (let index = 1; index <= expected.size; index++) {
    const item = found.get(index);
    if (!item) blocked.push('MISSING:' + index);
    else if (item.expiresAt <= now) blocked.push('EXPIRED:' + index);
    else refs.push({ index, ref:item.ref, bytes:item.bytes, sha256:item.sha256, expiresAt:item.expiresAt });
  }
  return { ok:!blocked.length, refs, usage:blocked.length ? null : scope.usage, blocked };
}

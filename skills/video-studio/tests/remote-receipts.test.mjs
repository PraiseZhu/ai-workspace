import test from 'node:test';
import assert from 'node:assert/strict';
import { checkReceipt } from '../scripts/lib/remote-receipts.mjs';

const binding = { orderId:'demo', owner:'studio', connection:'primary', instance:'job',
  capability:'mivo.video.gen', usage:'pilot', version:2 };
const items = [{ index:1, bytes:10, sha256:'a'.repeat(64) }, { index:2, bytes:11, sha256:'b'.repeat(64) }];
const scope = { ...binding, items };
function receipt({index, bytes, sha256}) {
  const readback = { ref:'asset-' + index, owner:'studio', private:true, location:'cloud', bytes, sha256 };
  return {...binding, ...readback, service:'mivo', entry:'official', index, expiresAt:100, readback};
}
const [first, second] = items.map(receipt);
const verify = (receipts, opts = {}) => checkReceipt({orderId:'demo', scope, receipts, now:99, ...opts});

test('SC2 乱序齐件只返获准用途和私有引用，漏件、过期、双报均不放行', () => {
  const result = verify([second, first]);
  assert.equal(result.ok, true);
  assert.equal(result.usage, 'pilot');
  assert.deepEqual(result.refs.map(r => r.ref), ['asset-1','asset-2']);
  assert.deepEqual(verify([second]).blocked, ['MISSING:1']);
  assert.equal(verify([second]).usage, null);
  assert.deepEqual(verify([first, second], {now:100}).blocked, ['EXPIRED:1','EXPIRED:2']);
  for (const receipts of [[first,first], [second,second], [], null, [null], [first, second, first]]) {
    assert.equal(verify(receipts).ok, false);
  }
  assert.equal(verify([first,second], {scope:{...binding, items:[items[0], items[0]]}}).ok, false);
});

test('SC2 拒绝换单、换实例、越权用途、非正式入口及存储端回读不符', () => {
  const changes = { orderId:'elsewhere', version:3, instance:'job2', connection:'backup', owner:'other',
    capability:'mivo.video.edit', usage:'delivery', entry:'test', service:'unknown', private:false,
    location:'personal', index:2, bytes:11, sha256:'b'.repeat(64), ref:'file:///original',
    readback:null, url:'https://example.invalid', expiresAt:NaN };
  for (const [key,value] of Object.entries(changes)) {
    const invalid = verify([{...first,[key]:value}, second]);
    assert.equal(invalid.ok, false, key);
    assert.deepEqual(invalid.refs, []);
    if (key in first.readback) {
      assert.equal(verify([{...first,readback:{...first.readback,[key]:value}}, second]).ok, false, key);
    }
  }
});

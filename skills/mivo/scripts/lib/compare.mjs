export const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const nonempty = value => typeof value === 'string' && value.trim().length > 0;

// Only schema-owned paths reach diagnostics. Never echo unexpected keys or asset data.
export function compare(expected, observed, path, fail) {
  if (observed == null) return fail(path, 'unverified');
  if (Array.isArray(expected)) {
    if (!Array.isArray(observed)) return fail(path, 'mismatch');
    compare(expected.length, observed.length, path + '.length', fail);
    expected.forEach((item, i) => compare(item, observed[i], path + '[' + i + ']', fail));
  } else if (record(expected)) {
    if (!record(observed)) return fail(path, 'mismatch');
    for (const [key, value] of Object.entries(expected)) {
      compare(value, observed[key], path + '.' + key, fail);
    }
    if (Object.keys(observed).some(key => !Object.hasOwn(expected, key))) fail(path, 'unexpected');
  } else if (expected !== observed) fail(path, 'mismatch');
}

export function checkAssets(plan, route, fail) {
  const refs = plan.refs;
  if (!Array.isArray(refs) || refs.length < route.min || refs.length > route.max) {
    fail('refs', 'count');
    if (!Array.isArray(refs)) return;
  }
  for (const role of route.required) {
    if (refs.filter(ref => ref?.role === role).length !== 1) fail('refs', 'missing-' + role);
  }
  const ids = new Set();
  refs.forEach((ref, i) => {
    const path = 'refs[' + i + ']';
    if (!record(ref) || Object.keys(ref).some(k => !['id','sha256','number','role'].includes(k))) {
      return fail(path, 'invalid');
    }
    if (!nonempty(ref.id) || ids.has(ref.id)) fail(path + '.id', 'ambiguous');
    ids.add(ref.id);
    if (!nonempty(ref.sha256) || !/^[a-f0-9]{64}$/.test(ref.sha256)) fail(path + '.sha256', 'unverified');
    if (!Number.isSafeInteger(ref.number) || ref.number < 1) fail(path + '.number', 'invalid');
    if (!route.roles.includes(ref.role)) fail(path + '.role', 'unsupported');
  });
  if (route.required.includes('master') && refs[0]?.role !== 'master') fail('refs[0].role', 'master-first');
  if (plan.task === 'sample') {
    refs.forEach((ref, i) => {
      if (ref?.role !== ['first','last'][i]) fail('refs[' + i + '].role', 'frame-order');
    });
  }
}

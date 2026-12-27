// v1 accepts raw intent locally. Free text, facts and references never leave intake.
const required = ['version', 'requestId', 'projectKey', 'intent', 'outputs', 'restrictions', 'facts', 'sourceRefs'];
const optional = ['requestedModes', 'defaultModes'];
const fields = new Set([...required, ...optional]);

export const record = value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
export const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/@#-]{0,127}$/.test(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
export const list = (values, valid = identifier) => Array.isArray(values) &&
  new Set(values).size === values.length && Array.from(values).every(valid);

export function validate(input) {
  if (!record(input)) return { ok: false, reason: 'invalid_input' };
  const missing = required.filter(key => !Object.hasOwn(input, key));
  if (missing.length) return { ok: false, reason: 'missing_fields', missing };
  if (input.version !== 1) return { ok: false, reason: 'unsupported_version' };
  if (Object.keys(input).some(key => !fields.has(key)) ||
      !identifier(input.requestId) || !identifier(input.projectKey) || !text(input.intent) ||
      !record(input.facts) || !list(input.outputs) || !input.outputs.length ||
      !list(input.sourceRefs, text) || !input.sourceRefs.length || !list(input.restrictions) ||
      optional.some(key => Object.hasOwn(input, key) && !list(input[key]))) {
    return { ok: false, reason: 'invalid_fields' };
  }
  return { ok: true };
}

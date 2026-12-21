// @ts-check
/**
 * Zero-dependency TOML 1.0 syntax & structural validator (pure JS).
 *
 * Used by apply-harness-live.mjs so Codex config.toml validation works identically on every
 * workstation (including macOS hosts with Apple Python 3.9 that lack stdlib tomllib, Windows,
 * and isolated environments without Python). Error messages contain ONLY line/column positions
 * and fixed category tokens — never raw file content.
 */

const BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;
const INT_DEC_RE = /^[+-]?(?:0|[1-9](?:_?[0-9])*)$/;
const INT_HEX_RE = /^0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/;
const INT_OCT_RE = /^0o[0-7](?:_?[0-7])*$/;
const INT_BIN_RE = /^0b[01](?:_?[01])*$/;
const FLOAT_RE = /^[+-]?(?:(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*(?:[eE][+-]?[0-9](?:_?[0-9])*)?|[eE][+-]?[0-9](?:_?[0-9])*)|inf|nan)$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/;
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))?$/;

function isValidDateParts(y, m, d) {
  if (m < 1 || m > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const maxDay = [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m];
  return d <= maxDay;
}

function isValidTimeParts(hh, mm, ss) {
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && ss >= 0 && ss <= 60;
}

function isValidTemporalToken(tok) {
  let m = DATE_RE.exec(tok);
  if (m) return isValidDateParts(Number(m[1]), Number(m[2]), Number(m[3]));
  m = TIME_RE.exec(tok);
  if (m) return isValidTimeParts(Number(m[1]), Number(m[2]), Number(m[3]));
  m = DATETIME_RE.exec(tok);
  if (!m) return false;
  if (!isValidDateParts(Number(m[1]), Number(m[2]), Number(m[3]))) return false;
  if (!isValidTimeParts(Number(m[4]), Number(m[5]), Number(m[6]))) return false;
  if (m[7]) {
    const oh = Number(m[8]);
    const om = Number(m[9]);
    if (oh > 23 || om > 59) return false;
  }
  return true;
}

function makeTable({ explicit = false, inline = false, dotted = false } = {}) {
  return { kind: 'table', explicit, inline, dotted, children: new Map() };
}

function makeArray() {
  return { kind: 'array', items: [] };
}

export function parseTomlStrict(input) {
  const src = String(input ?? '').replace(/\r\n/g, '\n');
  const len = src.length;
  let pos = 0;
  let line = 1;
  let col = 1;

  function err(code) {
    /** @type {NodeJS.ErrnoException} */
    const e = new Error(`${code} (line ${line} col ${col})`);
    e.code = code;
    return e;
  }

  function peek(offset = 0) {
    return pos + offset < len ? src[pos + offset] : '';
  }

  function advance() {
    const ch = src[pos++];
    if (ch === '\n') {
      line += 1;
      col = 1;
    } else {
      col += 1;
    }
    return ch;
  }

  function skipWs() {
    while (pos < len && (src[pos] === ' ' || src[pos] === '\t')) advance();
  }

  function isIllegalControl(ch, { allowNewline = false } = {}) {
    const code = ch.charCodeAt(0);
    if (code === 0x09) return false; // horizontal tab allowed
    if (allowNewline && code === 0x0a) return false;
    return code <= 0x1f || code === 0x7f;
  }

  function skipComment() {
    if (peek() === '#') {
      advance();
      while (pos < len && peek() !== '\n') {
        if (isIllegalControl(peek())) throw err('invalid-toml-control-char');
        advance();
      }
    }
  }

  function skipWsAndNewlines() {
    while (pos < len) {
      const ch = peek();
      if (ch === ' ' || ch === '\t' || ch === '\n') {
        advance();
      } else if (ch === '#') {
        skipComment();
      } else {
        break;
      }
    }
  }

  function readBasicEscape() {
    if (pos >= len) throw err('invalid-toml-escape');
    const esc = advance();
    const simple = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
    if (Object.prototype.hasOwnProperty.call(simple, esc)) return simple[esc];
    if (esc === 'u' || esc === 'U') {
      const width = esc === 'u' ? 4 : 8;
      let hex = '';
      for (let i = 0; i < width; i += 1) {
        if (!/[0-9A-Fa-f]/.test(peek())) throw err('invalid-toml-escape');
        hex += advance();
      }
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) throw err('invalid-toml-escape');
      return String.fromCodePoint(cp);
    }
    throw err('invalid-toml-escape');
  }

  function parseBasicString() {
    advance(); // opening "
    let out = '';
    while (pos < len) {
      const ch = peek();
      if (ch === '"') {
        advance();
        return out;
      }
      if (ch === '\n') throw err('unclosed-toml-string');
      if (ch === '\\') {
        advance();
        out += readBasicEscape();
        continue;
      }
      if (isIllegalControl(ch)) throw err('invalid-toml-control-char');
      out += advance();
    }
    throw err('unclosed-toml-string');
  }

  function parseLiteralString() {
    advance(); // opening '
    let out = '';
    while (pos < len) {
      const ch = peek();
      if (ch === "'") {
        advance();
        return out;
      }
      if (ch === '\n') throw err('unclosed-toml-string');
      if (isIllegalControl(ch)) throw err('invalid-toml-control-char');
      out += advance();
    }
    throw err('unclosed-toml-string');
  }

  function parseMultilineBasicString() {
    advance(); advance(); advance();
    if (peek() === '\n') advance();
    while (pos < len) {
      if (peek() === '"' && peek(1) === '"' && peek(2) === '"') {
        let q = 0;
        while (peek(q) === '"') q += 1;
        if (q > 5) throw err('invalid-toml-string');
        for (let i = 0; i < q; i += 1) advance();
        return;
      }
      const ch = peek();
      if (ch === '\\') {
        advance();
        let wsIdx = 0;
        while (peek(wsIdx) === ' ' || peek(wsIdx) === '\t') wsIdx += 1;
        if (peek(wsIdx) === '\n') {
          while (pos < len && (peek() === ' ' || peek() === '\t' || peek() === '\n')) advance();
          continue;
        }
        readBasicEscape();
        continue;
      }
      if (isIllegalControl(ch, { allowNewline: true })) throw err('invalid-toml-control-char');
      advance();
    }
    throw err('unclosed-toml-string');
  }

  function parseMultilineLiteralString() {
    advance(); advance(); advance();
    if (peek() === '\n') advance();
    while (pos < len) {
      if (peek() === "'" && peek(1) === "'" && peek(2) === "'") {
        let q = 0;
        while (peek(q) === "'") q += 1;
        if (q > 5) throw err('invalid-toml-string');
        for (let i = 0; i < q; i += 1) advance();
        return;
      }
      if (isIllegalControl(peek(), { allowNewline: true })) throw err('invalid-toml-control-char');
      advance();
    }
    throw err('unclosed-toml-string');
  }

  function parseSingleKey() {
    const ch = peek();
    if (ch === '"') return parseBasicString();
    if (ch === "'") return parseLiteralString();
    let key = '';
    while (pos < len && /[A-Za-z0-9_-]/.test(peek())) {
      key += advance();
    }
    if (!key || !BARE_KEY_RE.test(key)) throw err('invalid-toml-key');
    return key;
  }

  function parseDottedKey() {
    const keys = [parseSingleKey()];
    while (true) {
      skipWs();
      if (peek() !== '.') break;
      advance();
      skipWs();
      keys.push(parseSingleKey());
    }
    return keys;
  }

  function assignKey(table, keys, valNode) {
    let cur = table;
    for (let i = 0; i < keys.length - 1; i += 1) {
      const k = keys[i];
      let next = cur.children.get(k);
      if (!next) {
        next = makeTable({ explicit: false, inline: false, dotted: true });
        cur.children.set(k, next);
      } else if (next.kind !== 'table' || next.inline) {
        throw err('duplicate-toml-key');
      }
      cur = next;
    }
    const last = keys[keys.length - 1];
    if (cur.children.has(last)) {
      throw err('duplicate-toml-key');
    }
    cur.children.set(last, valNode);
  }

  function resolveHeader(root, keys, isArray) {
    let cur = root;
    for (let i = 0; i < keys.length - 1; i += 1) {
      const k = keys[i];
      let next = cur.children.get(k);
      if (!next) {
        next = makeTable({ explicit: false, inline: false, dotted: false });
        cur.children.set(k, next);
      }
      if (next.kind === 'array') {
        cur = next.items[next.items.length - 1];
      } else if (next.kind === 'table' && !next.inline) {
        cur = next;
      } else {
        throw err('invalid-toml-table');
      }
    }
    const last = keys[keys.length - 1];
    const existing = cur.children.get(last);
    if (isArray) {
      if (!existing) {
        const arr = makeArray();
        const elem = makeTable({ explicit: true, inline: false, dotted: false });
        arr.items.push(elem);
        cur.children.set(last, arr);
        return elem;
      }
      if (existing.kind !== 'array') throw err('duplicate-toml-table');
      const elem = makeTable({ explicit: true, inline: false, dotted: false });
      existing.items.push(elem);
      return elem;
    }
    if (!existing) {
      const tbl = makeTable({ explicit: true, inline: false, dotted: false });
      cur.children.set(last, tbl);
      return tbl;
    }
    if (existing.kind !== 'table' || existing.explicit || existing.inline || existing.dotted) {
      throw err('duplicate-toml-table');
    }
    existing.explicit = true;
    return existing;
  }

  function parseArray() {
    advance(); // [
    skipWsAndNewlines();
    if (peek() === ']') {
      advance();
      return { kind: 'value' };
    }
    while (pos < len) {
      parseValue();
      skipWsAndNewlines();
      if (peek() === ',') {
        advance();
        skipWsAndNewlines();
        if (peek() === ']') {
          advance();
          return { kind: 'value' };
        }
        continue;
      }
      if (peek() === ']') {
        advance();
        return { kind: 'value' };
      }
      throw err('invalid-toml-array');
    }
    throw err('unclosed-toml-array');
  }

  function parseInlineTable() {
    advance(); // {
    const tbl = makeTable({ explicit: true, inline: true, dotted: false });
    skipWs();
    if (peek() === '}') {
      advance();
      return tbl;
    }
    while (pos < len) {
      if (peek() === '\n') throw err('invalid-toml-inline-table');
      const keys = parseDottedKey();
      skipWs();
      if (peek() !== '=') throw err('invalid-toml-inline-table');
      advance();
      skipWs();
      const valNode = parseValue();
      assignKey(tbl, keys, valNode);
      skipWs();
      if (peek() === ',') {
        advance();
        skipWs();
        if (peek() === '}' || peek() === '\n' || pos >= len) throw err('invalid-toml-inline-table');
        continue;
      }
      if (peek() === '}') {
        advance();
        return tbl;
      }
      throw err('unclosed-toml-inline-table');
    }
    throw err('unclosed-toml-inline-table');
  }

  function parseScalar() {
    let tok = '';
    while (pos < len) {
      const ch = peek();
      if (ch === '\n' || ch === '#' || ch === ',' || ch === ']' || ch === '}') break;
      if (ch === ' ' || ch === '\t') {
        if (DATE_RE.test(tok) && /^\d{2}:\d{2}:\d{2}/.test(src.slice(pos + 1, pos + 9))) {
          tok += advance();
          continue;
        }
        break;
      }
      tok += advance();
    }
    if (!tok) throw err('missing-toml-value');
    if (
      tok === 'true' ||
      tok === 'false' ||
      INT_DEC_RE.test(tok) ||
      INT_HEX_RE.test(tok) ||
      INT_OCT_RE.test(tok) ||
      INT_BIN_RE.test(tok) ||
      FLOAT_RE.test(tok) ||
      isValidTemporalToken(tok)
    ) {
      return { kind: 'value' };
    }
    throw err('invalid-toml-value');
  }

  function parseValue() {
    const ch = peek();
    if (!ch || ch === '\n' || ch === '#') throw err('missing-toml-value');
    if (ch === '"' && peek(1) === '"' && peek(2) === '"') {
      parseMultilineBasicString();
      return { kind: 'value' };
    }
    if (ch === "'" && peek(1) === "'" && peek(2) === "'") {
      parseMultilineLiteralString();
      return { kind: 'value' };
    }
    if (ch === '"') {
      parseBasicString();
      return { kind: 'value' };
    }
    if (ch === "'") {
      parseLiteralString();
      return { kind: 'value' };
    }
    if (ch === '[') return parseArray();
    if (ch === '{') return parseInlineTable();
    return parseScalar();
  }

  const root = makeTable({ explicit: false, inline: false, dotted: false });
  let curTable = root;

  while (pos < len) {
    skipWs();
    const ch = peek();
    if (!ch) break;
    if (ch === '\n') {
      advance();
      continue;
    }
    if (ch === '#') {
      skipComment();
      if (peek() === '\n') advance();
      continue;
    }
    if (ch === '[') {
      const isArray = peek(1) === '[';
      advance();
      if (isArray) advance();
      skipWs();
      const keys = parseDottedKey();
      skipWs();
      if (peek() !== ']') throw err('invalid-toml-header');
      advance();
      if (isArray) {
        if (peek() !== ']') throw err('invalid-toml-header');
        advance();
      }
      skipWs();
      skipComment();
      if (pos < len && peek() !== '\n') throw err('invalid-toml-header');
      if (peek() === '\n') advance();
      curTable = resolveHeader(root, keys, isArray);
      continue;
    }

    const keys = parseDottedKey();
    skipWs();
    if (peek() !== '=') throw err('invalid-toml-statement');
    advance();
    skipWs();
    const valNode = parseValue();
    assignKey(curTable, keys, valNode);
    skipWs();
    skipComment();
    if (pos < len && peek() !== '\n') throw err('invalid-toml-trailing');
    if (peek() === '\n') advance();
  }

  return root;
}

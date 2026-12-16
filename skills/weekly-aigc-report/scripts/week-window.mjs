#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TZ = 'Asia/Shanghai';

function partsInTz(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const map = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    weekday: weekdayMap[map.weekday],
  };
}

function zonedMidnightUtcMs(y, m, d) {
  return Date.UTC(y, m - 1, d, 0, 0, 0) - 8 * 3600 * 1000;
}

export function weekWindow(now = new Date()) {
  const p = partsInTz(now, TZ);
  const daysFromMonday = (p.weekday + 6) % 7;
  const thisMonday = new Date(Date.UTC(p.year, p.month - 1, p.day));
  thisMonday.setUTCDate(thisMonday.getUTCDate() - daysFromMonday);
  const lastMonday = new Date(thisMonday);
  lastMonday.setUTCDate(lastMonday.getUTCDate() - 7);
  const startMs = zonedMidnightUtcMs(
    lastMonday.getUTCFullYear(),
    lastMonday.getUTCMonth() + 1,
    lastMonday.getUTCDate(),
  );
  const endMs = zonedMidnightUtcMs(
    thisMonday.getUTCFullYear(),
    thisMonday.getUTCMonth() + 1,
    thisMonday.getUTCDate(),
  );
  return {
    timezone: TZ,
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString(),
    startMs,
    endMs,
    thisMondayLocal: `${thisMonday.getUTCFullYear()}-${String(thisMonday.getUTCMonth() + 1).padStart(2, '0')}-${String(thisMonday.getUTCDate()).padStart(2, '0')}`,
    lastMondayLocal: `${lastMonday.getUTCFullYear()}-${String(lastMonday.getUTCMonth() + 1).padStart(2, '0')}-${String(lastMonday.getUTCDate()).padStart(2, '0')}`,
  };
}

export function minutesTitleFromMonday(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number);
  return `${y}/${m}/${d} AIGC周会会议纪要`;
}

function selfTest() {
  const cases = [
    { name: '2026-08-17 Monday', now: '2026-08-17T01:00:00+08:00', start: '2026-08-09T16:00:00.000Z', end: '2026-08-16T16:00:00.000Z' },
    { name: 'cross-month first Monday Jan', now: '2026-01-05T10:00:00+08:00', start: '2025-12-28T16:00:00.000Z', end: '2026-01-04T16:00:00.000Z' },
    { name: 'cross-year Jan 1 midweek', now: '2026-01-01T12:00:00+08:00', start: '2025-12-21T16:00:00.000Z', end: '2025-12-28T16:00:00.000Z' },
  ];
  const fails = [];
  for (const c of cases) {
    const w = weekWindow(new Date(c.now));
    if (w.start !== c.start || w.end !== c.end) fails.push(`${c.name}: got ${w.start}..${w.end} want ${c.start}..${c.end}`);
    const w2 = weekWindow(new Date(c.now));
    if (JSON.stringify(w) !== JSON.stringify(w2)) fails.push(`${c.name}: not deterministic`);
  }
  const t1 = minutesTitleFromMonday('2026-08-17');
  const t2 = minutesTitleFromMonday('2026-11-02');
  if (t1 !== '2026/8/17 AIGC周会会议纪要') fails.push(`title Aug: ${t1}`);
  if (t2 !== '2026/11/2 AIGC周会会议纪要') fails.push(`title Nov: ${t2}`);
  if (fails.length) {
    console.error(fails.join('\n'));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, cases: cases.length }, null, 2));
}

const isCli = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const argv = process.argv.slice(2);
  if (argv.includes('--self-test')) selfTest();
  else {
    const w = weekWindow();
    if (argv.includes('--out')) writeFileSync(argv[argv.indexOf('--out') + 1], JSON.stringify(w, null, 2));
    console.log(JSON.stringify(w, null, 2));
  }
}

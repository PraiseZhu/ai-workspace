import { readFileSync } from 'node:fs';

const table = JSON.parse(readFileSync(new URL('visual-routes.v1.json', import.meta.url)));
export const strings = a => Array.isArray(a) && a.every(x => typeof x === 'string' && x.trim());
export function routeFor(input, role) {
  if (table.schema !== 1 || input?.schema !== 1 ||
      Object.keys(input).some(k => !['schema','task','stage','intent','terms','constraints','need'].includes(k)) ||
      ![input.terms, input.constraints, input.need].every(strings) ||
      !['consult','draft','execute','quoted','negated'].includes(input.intent)) return null;
  const row = table.routes.find(r => r.task === input.task && r.stage === input.stage);
  if (!row || !row.allowed_role.includes(role)) return null;
  if (['quoted','negated'].includes(input.intent)) return table.routes.find(r => r.task === 'bypass');
  if (row.task === 'film-roll' && input.intent !== 'execute') return table.routes.find(r => r.task === 'analysis');
  return row;
}

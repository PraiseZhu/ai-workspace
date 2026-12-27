import { identifier, list, record } from './schema.mjs';
import { assertIndependent, assertRoleAllowed } from '../../skills/approve-exec/scripts/lib/seat-check.mjs';

export const flows = Object.freeze({
  engineering: '提交与回归结果', qa: '验证范围与复现记录', research: '结论与来源',
  design: '设计稿与验收说明', video: '成片与授权核对', migration: '切换与回退依据',
  ops: '状态回读与恢复依据', release: '目标版本与发布回执',
});

export function requireValid(condition) {
  if (!condition) throw new TypeError('invalid-input');
}

export function independent(author, reviewer) {
  if (![author, reviewer].every(s => record(s) && identifier(s.model) && identifier(s.harness) &&
      !('current_route' in s) && !('merged' in s))) return false;
  try {
    assertRoleAllowed(author, '作者');
    assertRoleAllowed(reviewer, '独立审查');
    assertIndependent(author, reviewer);
    return true;
  } catch {
    return false;
  }
}

export function validateTeam(team) {
  requireValid(record(team) && identifier(team.id) && list(team.roles) &&
    list(team.devices) && typeof team.available === 'boolean' &&
    ['author', 'reviewer', 'tester'].every(key => record(team[key]) &&
      identifier(team[key].model) && identifier(team[key].harness)));
}

// Teams include reserved review and test seats. Never silently replace an explicit choice.
export function selectTeam(stage, teams) {
  const options = teams.filter(team => team.available && team.roles.includes(stage.role) &&
    stage.deviceNeeds.every(device => team.devices.includes(device)) &&
    independent(team.author, team.reviewer) && independent(team.author, team.tester));
  if (stage.requested) return [options.find(t => t.id === stage.requested), 'requested'];
  const preferred = options.find(t => t.id === stage.confirmedDefault);
  return preferred ? [preferred, 'default'] : [options[0], 'available'];
}

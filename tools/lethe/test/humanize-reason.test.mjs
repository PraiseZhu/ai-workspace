import { describe, expect, it } from 'vitest';
import { humanizeReason, IDLE_LINE } from '../scripts/worktree-patrol.mjs';

describe('humanizeReason（只改给人看的字，不改台账码）', () => {
  it('探针码换成一句人话', () => {
    expect(humanizeReason('stale-registry: 目录已不在,v1 零 prune 零删除')).toBe('目录已经不在，先没动');
    expect(humanizeReason('unsupported-loss-shape: 含 1 个嵌套 git 仓,v1 无等价归档')).toBe('里面还有别的仓库，先没动');
    expect(humanizeReason('open-pr: 分支 feat-x 有在途 PR')).toBe('有在途的 PR，先留着');
    expect(humanizeReason('primary-checkout: 仓根现场,任何配置下永不动')).toBe('这是主仓库现场，不能清');
  });

  it('空原因有兜底', () => {
    expect(humanizeReason('')).toBe('原因不明，先没动');
    expect(humanizeReason(null)).toBe('原因不明，先没动');
  });

  it('空转文案是一行、没有六段标题', () => {
    expect(IDLE_LINE).toBe('Worktree 跟上轮一致，没清。');
    expect(IDLE_LINE).not.toContain('##');
    expect(IDLE_LINE.split('\n')).toHaveLength(1);
  });
});

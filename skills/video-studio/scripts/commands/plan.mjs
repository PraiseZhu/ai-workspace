import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';
import { planFilm } from '../lib/plan.mjs';

export const summary = '现算每镜风险分、标出最该先做样片的 3 镜并给出推荐做法（A/C）';
export const usage = 'vs.mjs plan --film <目录> [--lib <资料库目录>] [--json]';

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.film) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'plan 需要提供 --film <目录>');
  }

  const res = planFilm(flags.film, {
    libDir: flags.lib,
    env: ctx.env,
  });

  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    const lines = [
      `PLAN film=${res.codename} samples=${res.sample_shots.join(',')}`,
      ...res.shots.map(
        (s) =>
          `  ${s.id} score=${s.risk_score} rec=${s.recommended_mode} (${s.recommendation_source})${s.is_sample ? ' [SAMPLE]' : ''}`,
      ),
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return EXIT_CODES.OK;
}

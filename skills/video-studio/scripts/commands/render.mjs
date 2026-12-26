import { renderShot } from '../lib/render.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';
import { storageOptionsFromFlags } from '../lib/storage-preflight.mjs';

export const summary = '做法 C：本机 three.js + 无头 Chrome 按帧号逐帧渲染一个镜头，编 ProRes 中间片并记来路';
export const usage = 'vs.mjs render --film <目录> --shot <镜头号> [--frames 0,48,96] [--storage-policy <文件>] [--est-gb <GB>] [--min-free-gb <GB>] [--json]';

export async function run(argv, ctx = {}) {
  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help'] });
  if (flags.help) {
    process.stdout.write(
      `${usage}\n` +
        '  不给 --frames：渲全部帧，校验后编 ProRes 中间片到 shots/<镜>/v<版本>/<镜>-render.mov\n' +
        '  给 --frames：只出这些帧的预览 PNG 到 shots/<镜>/v<版本>/preview/\n' +
        '  场景写法见 docs/render.md；需要先在技能目录运行 npm ci\n',
    );
    return EXIT_CODES.OK;
  }
  if (!flags.film) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_FILM', 'render 需要提供 --film <目录>');
  }
  if (!flags.shot) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_SHOT', 'render 需要提供 --shot <镜头号>');
  }
  const asJson = Boolean(flags.json || ctx.json);
  const env = ctx.env || process.env;
  const res = await renderShot(flags.film, String(flags.shot), {
    frames: flags.frames === undefined ? undefined : flags.frames,
    env,
    storage: storageOptionsFromFlags(flags, env),
    log: asJson ? () => {} : (line) => process.stderr.write(`${line}\n`),
  });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    const lines = [
      `RENDER_OK shot=${res.shot} version=${res.version} preview=${res.preview} frames=${res.frames.length}/${res.frame_count} size=${res.width}x${res.height} chrome=${res.chrome_version} three=${res.three_version}`,
      `scene_sha256=${res.scene_sha256}`,
      ...res.outputs.map((p) => `output ${p}`),
      ...res.frames.map((f) => `${f.sha256}  ${f.path}`),
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return EXIT_CODES.OK;
}

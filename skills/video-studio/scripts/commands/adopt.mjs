import { addCharacterRef, adoptProject, bumpLegacyShotVersion, rebaseLegacyProject } from '../lib/film.mjs';
import { EXIT_CODES, VsError, parseCliArgs } from '../lib/paths.mjs';
import { storageOptionsFromFlags } from '../lib/storage-preflight.mjs';

export const summary = '把已有项目接管为片子，或将已有 film.json 的旧片迁入新流程（只新增缺失目录和迁入标记，不改动已有文件），或在迁入片开拍前按新定稿更新角色、设定卡和镜头契约';
export const usage = [
  'vs.mjs adopt --project <目录> --asset-list <清单.json> [--title <片名>] [--codename <代号>] [--series <系列>] [--aspect 16:9] [--fps 24] [--resolution 1920x1080] [--warmth-unit ratio|diff] [--storage-policy <文件>] [--est-gb <GB>] [--min-free-gb <GB>] [--json]',
  'vs.mjs adopt --project <目录> --legacy-migrate [--check] [--storage-policy <文件>] [--est-gb <GB>] [--min-free-gb <GB>] [--json]',
  'vs.mjs adopt character-refs --project <目录> --character <id> --ref <片内图> --label <说明> [--derived-from <来源>] [--region <x,y,w,h>] --reason <原因> [--dry-run] [--json]',
  'vs.mjs adopt shot-version --project <目录> --shot <镜号> --reason <原因> [--dry-run] [--json]',
  'vs.mjs adopt rebase --project <目录> [--cast <[角色ID=]定稿目录> ...] [--character-map <对应表.json>] [--board <分镜版本目录>] [--reason <原因>] [--dry-run] [--json]',
].join('\n');
// 冷暖口径：拆解清单的 warmth_rb 是 R/B 比值还是 R − B 差值。不写按清单的 warmth_rb_unit 或数值自动判；差值不写进 targets.warmth_rb。

function formatRebaseText(res) {
  const lines = [];
  const prefix = res.dry_run ? 'LEGACY_REBASE_DRY_RUN' : 'LEGACY_REBASE_OK';
  lines.push(
    `${prefix} ${res.film_dir} film_sha=${res.from_film_sha256.slice(0, 12)}->${res.to_film_sha256.slice(0, 12)} characters=${res.characters.length} shots=${res.shots.length} referenced_shots=${res.shot_character_references.length}`,
  );
  for (const ch of res.characters) {
    for (const diff of ch.film_changes) {
      lines.push(`CHAR ${ch.id} film.${diff.field}: ${JSON.stringify(diff.before)} -> ${JSON.stringify(diff.after)}`);
    }
    for (const diff of ch.bible_changes) {
      lines.push(`CHAR ${ch.id} bible.${diff.field}: ${JSON.stringify(diff.before)} -> ${JSON.stringify(diff.after)}`);
    }
    if (ch.preserved_fields.film.length > 0 || ch.preserved_fields.bible.length > 0) {
      lines.push(
        `CHAR ${ch.id} preserved: film=[${ch.preserved_fields.film.join(',')}] bible=[${ch.preserved_fields.bible.join(',')}]`,
      );
    }
  }
  for (const shot of res.shots) {
    const charsLabel = shot.characters.length ? shot.characters.join(',') : 'none';
    lines.push(
      `SHOT ${shot.id} order=${shot.order.before}->${shot.order.after} frames=${shot.frames.before}->${shot.frames.after} duration_sec=${shot.duration_sec.before}->${shot.duration_sec.after} characters=${charsLabel}`,
    );
    if (shot.character_changes?.renamed?.length > 0) {
      lines.push(
        `  chars_renamed: ${shot.character_changes.renamed.map((r) => `${r.from}->${r.to}`).join(', ')}`,
      );
    }
    if (shot.character_changes?.added?.length > 0) {
      lines.push(`  chars_added: ${shot.character_changes.added.join(', ')}`);
    }
    if (shot.character_changes?.removed?.length > 0) {
      lines.push(`  chars_removed: ${shot.character_changes.removed.join(', ')}`);
    }
    if (shot.targets?.hero_image?.changed) {
      lines.push(
        `  targets.hero_image: ${shot.targets.hero_image.before ?? 'none'} -> ${shot.targets.hero_image.after ?? 'none'}`,
      );
    }
    if (shot.targets?.last_image?.changed) {
      lines.push(
        `  targets.last_image: ${shot.targets.last_image.before ?? 'none'} -> ${shot.targets.last_image.after ?? 'none'}`,
      );
    }
    if (Array.isArray(shot.contract_changes) && shot.contract_changes.length > 0) {
      lines.push(`  contract_changed_count: ${shot.contract_changed_count}`);
      for (const diff of shot.contract_changes) {
        lines.push(`  contract.${diff.field}: ${JSON.stringify(diff.before)} -> ${JSON.stringify(diff.after)}`);
      }
    }
    if (Array.isArray(shot.preserved_direction_diffs) && shot.preserved_direction_diffs.length > 0) {
      for (const diff of shot.preserved_direction_diffs) {
        lines.push(`  preserved_diff.${diff.field}: kept=${JSON.stringify(diff.kept)} board=${JSON.stringify(diff.board)}`);
      }
    }
    if (shot.character_references.length > 0) {
      const refSummary = shot.character_references
        .map((r) => `${r.character_id}@${r.field}`)
        .join(', ');
      lines.push(`  refs: ${refSummary}`);
    }
    if (shot.preserved_fields.length > 0) {
      lines.push(`  preserved: ${shot.preserved_fields.join(',')}`);
    }
  }
  if (Array.isArray(res.cleanup_errors) && res.cleanup_errors.length > 0) {
    for (const err of res.cleanup_errors) {
      lines.push(`WARN cleanup_failed: ${err.file} (${err.error})`);
    }
  }
  return `${lines.join('\n')}\n`;
}

export async function run(argv, ctx = {}) {
  if (argv[0] === 'character-refs') {
    const {flags, positionals} = parseCliArgs(argv.slice(1), {booleanFlags:['json','help','dry-run']});
    if (flags.help) {
      process.stdout.write(usage + '\n');
      return EXIT_CODES.OK;
    }
    const allowed = ['project','character','ref','label','derived-from','region','reason','dry-run','json'];
    if (positionals.length || Object.keys(flags).some(k => !allowed.includes(k)) ||
        ('dry-run' in flags && flags['dry-run'] !== true)) {
      throw new VsError(EXIT_CODES.RULE_REJECTED,'INVALID_OPTION','请核对补登参数');
    }
    if (flags.region !== undefined) {
      if (typeof flags.region !== 'string' || !/^\d+,\d+,\d+,\d+$/.test(flags.region)) {
        throw new VsError(EXIT_CODES.RULE_REJECTED,'INVALID_CHARACTER_REGION','人物框格式为 x,y,w,h 四个整数');
      }
      const [x,y,w,h] = flags.region.split(',').map(Number);
      flags.region = {x,y,w,h};
    }
    const result = addCharacterRef({...flags, derivedFrom:flags['derived-from'], dryRun:flags['dry-run'] === true});
    process.stdout.write((flags.json || ctx.json ? JSON.stringify(result,null,2) :
      `${result.dry_run ? '试跑' : '已补登'} ${result.character} ${result.before.film_sha256} → ${result.after.film_sha256}`) + '\n');
    return EXIT_CODES.OK;
  }
  if (argv[0] === 'shot-version') {
    const { flags, positionals } = parseCliArgs(argv.slice(1), { booleanFlags: ['json', 'help', 'dry-run'] });
    if (flags.help) {
      process.stdout.write(usage + '\n');
      return EXIT_CODES.OK;
    }
    if (positionals.length || Object.keys(flags).some(k => !['project', 'shot', 'reason', 'dry-run', 'json'].includes(k)) ||
        (flags['dry-run'] !== undefined && flags['dry-run'] !== true)) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_OPTION', '请核对升版参数，试跑使用 --dry-run');
    }
    const result = bumpLegacyShotVersion({
      projectDir: flags.project, shot: flags.shot, reason: flags.reason, dryRun: flags['dry-run'] === true,
    });
    const rev = result.revision;
    process.stdout.write((flags.json || ctx.json ? JSON.stringify(result, null, 2) :
      `${result.dry_run ? '试跑' : '已升版'} ${rev.shot} v${rev.from_version} → v${rev.to_version}`) + '\n');
    return EXIT_CODES.OK;
  }
  if (argv[0] === 'rebase') {
    const { flags } = parseCliArgs(argv.slice(1), {
      booleanFlags: ['json', 'help', 'dry-run'],
      arrayFlags: ['cast'],
    });
    if (flags.help) {
      process.stdout.write(`${usage}\n`);
      return EXIT_CODES.OK;
    }
    const requireSingleString = (flagName) => {
      const val = flags[flagName];
      if (val === undefined) return null;
      if (Array.isArray(val)) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'DUPLICATE_OPTION', `参数 --${flagName} 只能指定一次，不允许重复传入`);
      }
      if (typeof val !== 'string' || !val.trim()) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_OPTION', `参数 --${flagName} 必须提供非空值`);
      }
      return val;
    };
    const projectFlag = requireSingleString('project');
    const filmFlag = requireSingleString('film');
    if (projectFlag && filmFlag) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'DUPLICATE_OPTION', '参数 --project 与 --film 不能同时重复传入');
    }
    const projectDir = projectFlag || filmFlag;
    if (!projectDir) {
      throw new VsError(EXIT_CODES.ERROR, 'MISSING_PROJECT', 'adopt rebase 需要提供 --project <目录>');
    }
    const rawCastList = flags.cast === undefined
      ? []
      : Array.isArray(flags.cast)
        ? flags.cast
        : [flags.cast];
    const castDirs = rawCastList.map((item) => {
      if (typeof item !== 'string' || !item.trim()) {
        throw new VsError(EXIT_CODES.CHECK_FAILED, 'INVALID_OPTION', '参数 --cast 必须提供非空目录路径');
      }
      return item;
    });
    const charMapFlag = requireSingleString('character-map');
    const mapFlag = requireSingleString('map');
    if (charMapFlag && mapFlag) {
      throw new VsError(EXIT_CODES.CHECK_FAILED, 'DUPLICATE_OPTION', '参数 --character-map 与 --map 不能同时重复传入');
    }
    const characterMapPath = charMapFlag || mapFlag;
    const boardDir = requireSingleString('board');
    const reason = requireSingleString('reason') || '';
    const res = rebaseLegacyProject({
      projectDir,
      castDirs,
      characterMapPath,
      boardDir,
      reason,
      dryRun: Boolean(flags['dry-run']),
      env: ctx.env || process.env,
    });
    if (flags.json || ctx.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(formatRebaseText(res));
    }
    return EXIT_CODES.OK;
  }

  const { flags } = parseCliArgs(argv, { booleanFlags: ['json', 'help', 'legacy-migrate', 'check'] });
  if (flags.help) {
    process.stdout.write(`${usage}\n`);
    return EXIT_CODES.OK;
  }
  if (!flags.project) {
    throw new VsError(EXIT_CODES.ERROR, 'MISSING_PROJECT', 'adopt 需要提供 --project <目录>');
  }
  const legacyMigrate = Boolean(flags['legacy-migrate']);
  const check = Boolean(flags.check);
  const res = adoptProject({
    projectDir: flags.project,
    assetListPath: flags['asset-list'],
    title: flags.title,
    codename: flags.codename,
    series: flags.series,
    aspect: flags.aspect || '16:9',
    fps: flags.fps !== undefined ? Number(flags.fps) : 24,
    resolution: flags.resolution || '1920x1080',
    warmthUnit: typeof flags['warmth-unit'] === 'string' ? flags['warmth-unit'] : undefined,
    legacyMigrate,
    check,
    storage: storageOptionsFromFlags(flags, ctx.env || process.env),
  });
  if (flags.json || ctx.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else if (legacyMigrate) {
    if (check) {
      const dirsLabel = res.missing_dirs.length ? res.missing_dirs.join(',') : 'none';
      process.stdout.write(
        `LEGACY_MIGRATE_CHECK ${res.film_dir} missing_dirs=${dirsLabel} marker=${res.marker_exists ? 'exists' : 'will_create'} film_sha=${res.film_sha256.slice(0, 12)}\n`,
      );
    } else {
      const dirsLabel = res.created_dirs.length ? res.created_dirs.join(',') : 'none';
      process.stdout.write(
        `LEGACY_MIGRATE_OK ${res.film_dir} created_dirs=${dirsLabel} marker=${res.marker_file} film_sha=${res.film_sha256.slice(0, 12)}\n`,
      );
    }
  } else {
    process.stdout.write(`ADOPT_OK ${res.film_dir} shots=${res.shot_count}${res.warmth_unit ? ` warmth_unit=${res.warmth_unit}` : ''}\n`);
  }
  return EXIT_CODES.OK;
}

import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendOrderRecord } from '../../../scripts/lib/orders.mjs';
import { sha256File } from '../../../scripts/lib/film.mjs';
import { createTempEnv, FIXTURES_DIR } from '../helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from '../approvals/signing-helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SYNTHETIC_SPEC = JSON.parse(readFileSync(join(HERE, 'spec.json'), 'utf8'));

function writeFileEnsureDir(absPath, content) {
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content);
}

export function createLegacyMigrateFixture(t, {
  withApproved = true,
  approvedVersion = 1,
  withDualSlotScope = false,
  withBudget = true,
  useArchivedVideoFallback = false,
  cardSegmentMap = null,
  expiresOffsetMs = 10 * 86400000,
  now = Date.now(),
} = {}) {
  const tmp = createTempEnv('legacy-migrate-');
  t.after(() => tmp.cleanup());

  const dir = join(tmp.root, 'film');
  cpSync(join(FIXTURES_DIR, 'film-sample'), dir, { recursive: true });

  const signing = createTestSigningEnv(tmp.root, tmp.env);
  const opts = { env: signing.envVerify, pubPath: signing.pubPath };

  const reviewV1 = join(dir, 'review', 'film-roll', 'v1');
  const archiveDir = join(reviewV1, 'archive');
  const checkDir = join(reviewV1, 'check');
  const boardHintDir = join(reviewV1, 'board');
  mkdirSync(archiveDir, { recursive: true });
  mkdirSync(checkDir, { recursive: true });
  mkdirSync(boardHintDir, { recursive: true });

  const segBuckets = new Map();
  for (const s of SYNTHETIC_SPEC.shots) {
    if (!segBuckets.has(s.prod_segment)) segBuckets.set(s.prod_segment, []);
    segBuckets.get(s.prod_segment).push(s.shot);
  }
  const segmentsData = Array.from(segBuckets.entries())
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([seg, ids]) => ({ scene: `SC${seg.padStart(2, '0')}`, ids }));

  writeFileSync(join(boardHintDir, 'board.json'), JSON.stringify({ version: approvedVersion }));
  writeFileSync(join(boardHintDir, 'segments.json'), JSON.stringify(segmentsData, null, 2));

  if (withApproved) {
    const approvedDir = join(dir, 'board', `v${approvedVersion}`);
    mkdirSync(approvedDir, { recursive: true });
    writeFileSync(
      join(approvedDir, 'approved.json'),
      JSON.stringify({
        script: { version: approvedVersion, approval: { approved: true, version: approvedVersion } },
        segments: {
          version: approvedVersion,
          approval: { approved: true, version: approvedVersion },
          data: segmentsData,
        },
      }),
    );
  }

  const expiresIso = new Date(now + expiresOffsetMs).toISOString();
  const createdBase = now - 2 * 86400000;

  const mapCardSeg = (seg) => (cardSegmentMap && cardSegmentMap[seg] ? cardSegmentMap[seg] : seg);
  const cardMeta = new Map();
  for (const cardDef of SYNTHETIC_SPEC.cards) {
    const mappedSeg = mapCardSeg(cardDef.segment);
    const relArchive = `review/film-roll/v1/archive/${cardDef.video_name}`;
    const absArchive = join(dir, relArchive);
    writeFileEnsureDir(absArchive, `synthetic-preview-${cardDef.segment}`);
    const sha = sha256File(absArchive);
    cardMeta.set(cardDef.segment, {
      segment: mappedSeg,
      shots: [...cardDef.shots],
      video: useArchivedVideoFallback ? `review/legacy-old/${cardDef.video_name}` : relArchive,
      actual_video: relArchive,
      sha256: sha,
      card: sha.slice(0, 12),
      items: [],
    });
  }

  const csvRows = [];
  const spliceInfo = {};

  for (let sIdx = 0; sIdx < SYNTHETIC_SPEC.shots.length; sIdx += 1) {
    const shotDef = SYNTHETIC_SPEC.shots[sIdx];
    const card = cardMeta.get(shotDef.card_segment);
    const mivoDrafts = [];

    if (shotDef.kind === 'local') {
      const cutRel = `shots/${shotDef.shot}/v1/${shotDef.shot}-render.mp4`;
      const cutAbs = join(dir, cutRel);
      writeFileEnsureDir(cutAbs, `synthetic-local-render-${shotDef.shot}`);
      const cutSha = sha256File(cutAbs);
      appendOrderRecord(dir, {
        type: 'render',
        source: 'render',
        shot: shotDef.shot,
        version: 1,
        step: 'render',
        credits: 0,
        files: [{ path: cutRel, sha256: cutSha }],
        created_at: new Date(createdBase + sIdx * 1000).toISOString(),
      });
      card.items.push({ shot: shotDef.shot, mivo_drafts: [] });
      csvRows.push([
        card.segment,
        card.card,
        shotDef.prod_segment,
        shotDef.shot,
        cutRel,
        cutSha,
        '本机渲染',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
      ]);
      continue;
    }

    if (shotDef.kind === 'dual_splice') {
      const parts = [];
      for (let dIdx = 0; dIdx < shotDef.drafts.length; dIdx += 1) {
        const d = shotDef.drafts[dIdx];
        const rawRel = `shots/${shotDef.shot}/v1/${d.order_id}.mp4`;
        const rawAbs = join(dir, rawRel);
        writeFileEnsureDir(rawAbs, `synthetic-draft-${d.order_id}`);
        const rawSha = sha256File(rawAbs);
        appendOrderRecord(dir, {
          type: 'order',
          order_id: d.order_id,
          shot: shotDef.shot,
          step: 'video',
          service: 'mivo',
          duration_sec: 5,
          video_model: 'minimax-h3',
          input_sha: `input-${d.order_id}`,
          created_at: new Date(createdBase + sIdx * 10000 + dIdx * 1000).toISOString(),
          ...(d.phase ? { phase: d.phase } : {}),
        });
        appendOrderRecord(dir, {
          type: 'collect',
          source: 'collect',
          shot: shotDef.shot,
          order_id: d.order_id,
          platform_order_id: d.platform_id,
          files: [{ path: rawRel, sha256: rawSha }],
        });
        parts.push({ path: rawRel, sha256: rawSha, draft: d });
        mivoDrafts.push({ message_id: d.platform_id, source_draft: rawRel, expires_utc: expiresIso });
      }
      const cutRel = `shots/${shotDef.shot}/v1/${shotDef.shot}-spliced.mp4`;
      const cutAbs = join(dir, cutRel);
      writeFileEnsureDir(cutAbs, `synthetic-spliced-${shotDef.shot}`);
      const cutSha = sha256File(cutAbs);
      const spliceRecordRel = `edit/${shotDef.shot.toLowerCase()}-splice.json`;
      const spliceRecordAbs = join(dir, spliceRecordRel);
      const spliceDoc = {
        schema: 1,
        shot: shotDef.shot,
        output: { path: cutRel, sha256: cutSha, frames: 120, fps: 24, resolution: '854x480' },
        part_a: { path: parts[0].path, sha256: parts[0].sha256, frame_range_inclusive: [0, 59], frame_count: 60 },
        part_b: { path: parts[1].path, sha256: parts[1].sha256, frame_range_inclusive: [60, 119], frame_count: 60 },
        cut_frame: 60,
      };
      writeFileEnsureDir(spliceRecordAbs, JSON.stringify(spliceDoc, null, 2));
      Object.assign(spliceInfo, {
        shot: shotDef.shot,
        recordRel: spliceRecordRel,
        recordAbs: spliceRecordAbs,
        outputRel: cutRel,
        outputAbs: cutAbs,
        outputSha: cutSha,
        partA: parts[0],
        partB: parts[1],
      });

      card.items.push({ shot: shotDef.shot, mivo_drafts: mivoDrafts });
      for (const p of parts) {
        csvRows.push([
          card.segment,
          card.card,
          shotDef.prod_segment,
          shotDef.shot,
          cutRel,
          cutSha,
          p.draft.order_id,
          p.draft.platform_id,
          p.draft.phase || '缺阶段',
          p.draft.legacy_segment || '',
          '5',
          '5.0417',
          expiresIso,
          p.path,
          p.sha256,
        ]);
      }
      continue;
    }

    // Normal draft (possibly with multiple drafts where a non-latest draft is selected)
    let selectedInfo = null;
    for (let dIdx = 0; dIdx < shotDef.drafts.length; dIdx += 1) {
      const d = shotDef.drafts[dIdx];
      const rawRel = `shots/${shotDef.shot}/v${dIdx + 1}/${d.order_id}.mp4`;
      const rawAbs = join(dir, rawRel);
      writeFileEnsureDir(rawAbs, `synthetic-draft-${d.order_id}`);
      const rawSha = sha256File(rawAbs);
      appendOrderRecord(dir, {
        type: 'order',
        order_id: d.order_id,
        shot: shotDef.shot,
        step: 'video',
        service: 'mivo',
        duration_sec: 5,
        video_model: 'minimax-h3',
        input_sha: `input-${d.order_id}`,
        created_at: new Date(createdBase + sIdx * 10000 + dIdx * 1000).toISOString(),
        ...(d.phase ? { phase: d.phase } : {}),
        ...(d.legacy_segment ? { segment: d.legacy_segment } : {}),
      });
      appendOrderRecord(dir, {
        type: 'collect',
        source: 'collect',
        shot: shotDef.shot,
        order_id: d.order_id,
        platform_order_id: d.platform_id,
        files: [{ path: rawRel, sha256: rawSha }],
      });
      if (d.selected) {
        const trimRel = `shots/${shotDef.shot}/v${dIdx + 1}/${d.order_id}-trim.mp4`;
        const trimAbs = join(dir, trimRel);
        writeFileEnsureDir(trimAbs, `synthetic-trim-${d.order_id}`);
        const trimSha = sha256File(trimAbs);
        appendOrderRecord(dir, {
          type: 'trim',
          source: 'trim',
          shot: shotDef.shot,
          order_id: d.order_id,
          step: 'trim',
          input_sha: rawSha,
          files: [{ path: trimRel, sha256: trimSha }],
        });
        selectedInfo = { draft: d, rawRel, rawSha, cutRel: trimRel, cutSha: trimSha };
      }
    }
    mivoDrafts.push({
      message_id: selectedInfo.draft.platform_id,
      source_draft: selectedInfo.cutRel,
      expires_utc: expiresIso,
    });
    card.items.push({ shot: shotDef.shot, mivo_drafts: mivoDrafts });
    csvRows.push([
      card.segment,
      card.card,
      shotDef.prod_segment,
      shotDef.shot,
      selectedInfo.cutRel,
      selectedInfo.cutSha,
      selectedInfo.draft.order_id,
      selectedInfo.draft.platform_id,
      selectedInfo.draft.phase || '缺阶段',
      selectedInfo.draft.legacy_segment || '',
      '5',
      '5.0417',
      expiresIso,
      selectedInfo.cutRel,
      selectedInfo.cutSha,
    ]);
  }

  const cards = Array.from(cardMeta.values()).map(({ actual_video, card, ...rest }) => rest);
  const manifestPath = join(archiveDir, 'preview-cards.json');
  writeFileSync(manifestPath, JSON.stringify({ cards }, null, 2));
  const manifestSha = sha256File(manifestPath);

  const csvHeader = [
    '预览卡', '卡号', '制作段', '镜号', '入剪文件', '入剪SHA256',
    '账本单号', '平台草稿号', '旧阶段', '旧段号', '请求秒数', '实出秒数',
    '保守截止北京时间', '原稿路径', '原稿SHA256',
  ];
  const csvPath = join(checkDir, 'upgrade-map.csv');
  const csvText = '\uFEFF' + [csvHeader, ...csvRows].map(r => r.join(',')).join('\n') + '\n';
  writeFileSync(csvPath, csvText, 'utf8');

  if (withBudget) {
    grantSignedBudget(dir, signing, { videoModel: 'minimax-h3', videos: 30, videoSec: 300 });
  }
  if (withDualSlotScope) {
    const packDir = join(dir, 'limits');
    mkdirSync(packDir, { recursive: true });
    writeFileSync(
      join(packDir, 'scope.json'),
      JSON.stringify({
        version: 1,
        upgrade_slot_adjustments: {
          adjustments: [
            {
              shot: 'S04',
              upgrades_after: 2,
              drafts: [{ message_id: 'plat-s04-a' }, { message_id: 'plat-s04-b' }],
            },
          ],
        },
      }),
    );
    grantSignedBudget(dir, signing, { gate: 'scope', packDir, images: null, videos: null, videoSec: null });
  }

  return {
    dir,
    signing,
    opts,
    now,
    ledger: join(dir, 'orders.jsonl'),
    csvPath,
    manifestPath,
    manifestSha,
    cards: Array.from(cardMeta.values()),
    spliceInfo,
  };
}

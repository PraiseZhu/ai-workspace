import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendOrderRecord } from '../../../../scripts/lib/orders.mjs';
import { sha256File } from '../../../../scripts/lib/film.mjs';
import { createTempEnv, FIXTURES_DIR } from '../../helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from '../../approvals/signing-helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const MULTI_MANUAL_SPEC = JSON.parse(readFileSync(join(HERE, 'spec.json'), 'utf8'));

function writeFileEnsureDir(absPath, content) {
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content);
}

export function createLegacyDeriveMultiManualFixture(t, {
  withApproved = true,
  approvedVersion = 1,
  withBudget = true,
  withDeriveRecords = true,
  usePrimarySourceAlias = false,
  expiresOffsetMs = 10 * 86400000,
  now = Date.now(),
} = {}) {
  const tmp = createTempEnv('legacy-migrate-derive-mm-');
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
  for (const s of MULTI_MANUAL_SPEC.shots) {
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

  const cardMeta = new Map();
  for (const cardDef of MULTI_MANUAL_SPEC.cards) {
    const relArchive = `review/film-roll/v1/archive/${cardDef.video_name}`;
    const absArchive = join(dir, relArchive);
    writeFileEnsureDir(absArchive, `synthetic-mm-preview-${cardDef.segment}`);
    const sha = sha256File(absArchive);
    cardMeta.set(cardDef.segment, {
      segment: cardDef.segment,
      shots: [...cardDef.shots],
      video: relArchive,
      sha256: sha,
      card: sha.slice(0, 12),
      items: [],
    });
  }

  // 第一轮：创建所有镜头的账本原稿（collect / trim）
  const baseByShot = {};
  for (let sIdx = 0; sIdx < MULTI_MANUAL_SPEC.shots.length; sIdx += 1) {
    const shotDef = MULTI_MANUAL_SPEC.shots[sIdx];
    let selectedInfo = null;
    const altDrafts = [];

    for (let dIdx = 0; dIdx < shotDef.drafts.length; dIdx += 1) {
      const d = shotDef.drafts[dIdx];
      const rawRel = `shots/${shotDef.shot}/v${dIdx + 1}/${d.order_id}.mp4`;
      const rawAbs = join(dir, rawRel);
      writeFileEnsureDir(rawAbs, `synthetic-mm-draft-${d.order_id}`);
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

      let sourceRel = rawRel;
      let sourceAbs = rawAbs;
      let sourceSha = rawSha;

      if (d.selected && shotDef.source_stage === 'trim') {
        sourceRel = `shots/${shotDef.shot}/v${dIdx + 1}/${d.order_id}-trim.mp4`;
        sourceAbs = join(dir, sourceRel);
        writeFileEnsureDir(sourceAbs, `synthetic-mm-trim-${d.order_id}`);
        sourceSha = sha256File(sourceAbs);
        appendOrderRecord(dir, {
          type: 'trim',
          source: 'trim',
          step: 'trim',
          shot: shotDef.shot,
          order_id: d.order_id,
          input_sha: rawSha,
          files: [{ path: sourceRel, sha256: sourceSha }],
          credits: 0,
          trim: { start_frame: 0, end_frame: 119, frames: 120, source_frames: 125 },
        });
      }

      const info = { draft: d, rawRel, rawAbs, rawSha, sourceRel, sourceAbs, sourceSha };
      if (d.selected) selectedInfo = info;
      else altDrafts.push(info);
    }

    baseByShot[shotDef.shot] = { shotDef, selectedInfo, altDrafts };
  }

  // 第二轮：生成入剪文件、派生记录、原卡清单与映射 CSV
  const csvRows = [];
  const shotsInfo = {};

  for (const shotDef of MULTI_MANUAL_SPEC.shots) {
    const { selectedInfo, altDrafts } = baseByShot[shotDef.shot];
    const card = cardMeta.get(shotDef.card_segment);

    let cutRel = selectedInfo.sourceRel;
    let cutAbs = selectedInfo.sourceAbs;
    let cutSha = selectedInfo.sourceSha;
    let recordRel = null;
    let recordAbs = null;
    let scriptRel = null;
    let scriptAbs = null;
    let scriptSha = null;
    let auxSources = null;
    let paramsRel = null;
    let paramsAbs = null;
    let paramsSha = null;
    let masksDirRel = null;
    let masksDirAbs = null;
    let maskFiles = null;

    if (shotDef.kind === 'derive_multi_source') {
      cutRel = `shots/${shotDef.shot}/v1/${shotDef.shot}-composite.mp4`;
      cutAbs = join(dir, cutRel);
      writeFileEnsureDir(cutAbs, `synthetic-mm-composite-output-${shotDef.shot}`);
      cutSha = sha256File(cutAbs);

      scriptRel = shotDef.script_path;
      scriptAbs = join(dir, scriptRel);
      const scriptBody = `# synthetic multi-source composite script for ${shotDef.shot}\nprint("composite")\n`;
      writeFileEnsureDir(scriptAbs, scriptBody);
      scriptSha = sha256File(scriptAbs);

      auxSources = shotDef.auxiliary_shots.map((auxShot) => {
        const auxBase = baseByShot[auxShot].selectedInfo;
        return {
          shot: auxShot,
          order_id: auxBase.draft.order_id,
          path: auxBase.sourceRel,
          abs: auxBase.sourceAbs,
          sha256: auxBase.sourceSha,
        };
      });

      recordRel = `edit/${shotDef.shot.toLowerCase()}-derive.json`;
      recordAbs = join(dir, recordRel);
      if (withDeriveRecords) {
        const primaryField = usePrimarySourceAlias ? 'primary_source' : 'source';
        writeFileEnsureDir(
          recordAbs,
          JSON.stringify(
            {
              type: 'derive',
              shot: shotDef.shot,
              [primaryField]: { path: selectedInfo.sourceRel, sha256: selectedInfo.sourceSha },
              auxiliary_sources: auxSources.map((a) => ({
                path: a.path,
                sha256: a.sha256,
              })),
              output: { path: cutRel, sha256: cutSha },
              process: {
                kind: 'composite',
                script: scriptRel,
                sha256: scriptSha,
              },
            },
            null,
            2,
          ),
        );
      }
    } else if (shotDef.kind === 'derive_manual_no_script') {
      cutRel = `shots/${shotDef.shot}/v1/${shotDef.shot}-manual-fix.mp4`;
      cutAbs = join(dir, cutRel);
      writeFileEnsureDir(cutAbs, `synthetic-mm-manual-fix-output-${shotDef.shot}`);
      cutSha = sha256File(cutAbs);

      paramsRel = shotDef.params_rel;
      paramsAbs = join(dir, paramsRel);
      writeFileEnsureDir(
        paramsAbs,
        JSON.stringify(
          {
            shot: shotDef.shot,
            tool: 'synthetic-manual-brush',
            feather: 4,
            passes: 2,
          },
          null,
          2,
        ),
      );
      paramsSha = sha256File(paramsAbs);

      masksDirRel = shotDef.masks_dir_rel;
      masksDirAbs = join(dir, masksDirRel);
      maskFiles = shotDef.mask_names.map((name, idx) => {
        const mRel = `${masksDirRel}/${name}`;
        const mAbs = join(dir, mRel);
        writeFileEnsureDir(mAbs, `synthetic-mask-${shotDef.shot}-${idx + 1}-${name}`);
        return {
          name,
          path: mRel,
          abs: mAbs,
          sha256: sha256File(mAbs),
        };
      });

      recordRel = `edit/${shotDef.shot.toLowerCase()}-derive.json`;
      recordAbs = join(dir, recordRel);
      if (withDeriveRecords) {
        writeFileEnsureDir(
          recordAbs,
          JSON.stringify(
            {
              type: 'derive',
              shot: shotDef.shot,
              source: { path: selectedInfo.sourceRel, sha256: selectedInfo.sourceSha },
              output: { path: cutRel, sha256: cutSha },
              process: {
                kind: 'manual_repair',
                manual_no_script: true,
                params_file: { path: paramsRel, sha256: paramsSha },
                masks: {
                  dir: masksDirRel,
                  count: maskFiles.length,
                  files: maskFiles.map(({ path: p, sha256 }) => ({ path: p, sha256 })),
                },
              },
            },
            null,
            2,
          ),
        );
      }
    } else if (shotDef.kind === 'derive_command') {
      cutRel = `shots/${shotDef.shot}/v1/${shotDef.shot}-grade.mp4`;
      cutAbs = join(dir, cutRel);
      writeFileEnsureDir(cutAbs, `synthetic-mm-grade-output-${shotDef.shot}`);
      cutSha = sha256File(cutAbs);

      recordRel = `edit/${shotDef.shot.toLowerCase()}-derive.json`;
      recordAbs = join(dir, recordRel);
      if (withDeriveRecords) {
        writeFileEnsureDir(
          recordAbs,
          JSON.stringify(
            {
              type: 'derive',
              shot: shotDef.shot,
              source: { path: selectedInfo.sourceRel, sha256: selectedInfo.sourceSha },
              output: { path: cutRel, sha256: cutSha },
              process: {
                kind: 'grade',
                command: shotDef.command,
              },
            },
            null,
            2,
          ),
        );
      }
    }

    card.items.push({
      shot: shotDef.shot,
      mivo_drafts: [
        {
          message_id: selectedInfo.draft.platform_id,
          source_draft: selectedInfo.sourceRel,
          expires_utc: expiresIso,
        },
      ],
    });

    csvRows.push([
      card.segment,
      card.card,
      shotDef.prod_segment,
      shotDef.shot,
      cutRel,
      cutSha,
      selectedInfo.draft.order_id,
      selectedInfo.draft.platform_id,
      selectedInfo.draft.phase || '缺阶段',
      '',
      '5',
      '5.0417',
      expiresIso,
      selectedInfo.sourceRel,
      selectedInfo.sourceSha,
    ]);

    shotsInfo[shotDef.shot] = {
      ...selectedInfo,
      cutRel,
      cutAbs,
      cutSha,
      recordRel,
      recordAbs,
      scriptRel,
      scriptAbs,
      scriptSha,
      auxSources,
      paramsRel,
      paramsAbs,
      paramsSha,
      masksDirRel,
      masksDirAbs,
      maskFiles,
      altDrafts,
    };
  }

  const cards = Array.from(cardMeta.values()).map(({ card, ...rest }) => rest);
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
    shots: shotsInfo,
  };
}

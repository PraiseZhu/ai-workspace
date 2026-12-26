import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendOrderRecord } from '../../../scripts/lib/orders.mjs';
import { sha256File } from '../../../scripts/lib/film.mjs';
import { createTempEnv, FIXTURES_DIR } from '../helpers.mjs';
import { createTestSigningEnv, grantSignedBudget } from '../approvals/signing-helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DERIVE_SPEC = JSON.parse(readFileSync(join(HERE, 'spec.json'), 'utf8'));

function writeFileEnsureDir(absPath, content) {
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content);
}

export function createLegacyDeriveFixture(t, {
  withApproved = true,
  approvedVersion = 1,
  withBudget = true,
  withDeriveRecords = true,
  withScriptOnDisk = true,
  expiresOffsetMs = 10 * 86400000,
  now = Date.now(),
} = {}) {
  const tmp = createTempEnv('legacy-migrate-derive-');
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
  for (const s of DERIVE_SPEC.shots) {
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
  for (const cardDef of DERIVE_SPEC.cards) {
    const relArchive = `review/film-roll/v1/archive/${cardDef.video_name}`;
    const absArchive = join(dir, relArchive);
    writeFileEnsureDir(absArchive, `synthetic-derive-preview-${cardDef.segment}`);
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

  const csvRows = [];
  const shotsInfo = {};

  for (let sIdx = 0; sIdx < DERIVE_SPEC.shots.length; sIdx += 1) {
    const shotDef = DERIVE_SPEC.shots[sIdx];
    const card = cardMeta.get(shotDef.card_segment);
    let selectedInfo = null;
    const altDrafts = [];

    for (let dIdx = 0; dIdx < shotDef.drafts.length; dIdx += 1) {
      const d = shotDef.drafts[dIdx];
      const rawRel = `shots/${shotDef.shot}/v${dIdx + 1}/${d.order_id}.mp4`;
      const rawAbs = join(dir, rawRel);
      writeFileEnsureDir(rawAbs, `synthetic-derive-draft-${d.order_id}`);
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
        const trimRel = `shots/${shotDef.shot}/v${dIdx + 1}/${d.order_id}-trim.mp4`;
        const trimAbs = join(dir, trimRel);
        writeFileEnsureDir(trimAbs, `synthetic-derive-trim-${d.order_id}`);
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
        sourceRel = trimRel;
        sourceAbs = trimAbs;
        sourceSha = trimSha;
      }

      if (d.selected) {
        selectedInfo = { draft: d, rawRel, rawAbs, rawSha, sourceRel, sourceAbs, sourceSha };
      } else {
        altDrafts.push({ draft: d, rawRel, rawAbs, rawSha });
      }
    }

    let cutRel = selectedInfo.sourceRel;
    let cutAbs = selectedInfo.sourceAbs;
    let cutSha = selectedInfo.sourceSha;
    let recordRel = null;
    let recordAbs = null;
    let scriptRel = null;
    let scriptAbs = null;
    let scriptSha = null;

    if (shotDef.kind === 'derive_typeset') {
      cutRel = `shots/${shotDef.shot}/v1/${shotDef.shot}-typeset.mp4`;
      cutAbs = join(dir, cutRel);
      writeFileEnsureDir(cutAbs, `synthetic-typeset-output-${shotDef.shot}`);
      cutSha = sha256File(cutAbs);

      scriptRel = shotDef.script_path;
      scriptAbs = join(dir, scriptRel);
      const scriptContent = '#!/usr/bin/env python3\n# synthetic typeset script\nprint("ok")\n';
      if (withScriptOnDisk) {
        writeFileEnsureDir(scriptAbs, scriptContent);
        scriptSha = sha256File(scriptAbs);
      } else {
        scriptSha = createHash('sha256').update(scriptContent, 'utf8').digest('hex');
      }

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
                kind: 'typeset',
                script: scriptRel,
                sha256: scriptSha,
              },
            },
            null,
            2,
          ),
        );
      }
    } else if (shotDef.kind === 'derive_patch') {
      cutRel = `shots/${shotDef.shot}/v1/${shotDef.shot}-patch.mp4`;
      cutAbs = join(dir, cutRel);
      writeFileEnsureDir(cutAbs, `synthetic-patch-output-${shotDef.shot}`);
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
                kind: 'patch',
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

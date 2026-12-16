import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runVs } from '../helpers.mjs';

export function createTestSigningEnv(root, baseEnv = process.env, { keyEntryName = 'TEST_VS_SIGN_KEY' } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  const pubDir = join(root, 'pub');
  const approvalsDir = join(root, 'video-approvals');
  mkdirSync(pubDir, { recursive: true });
  mkdirSync(approvalsDir, { recursive: true });

  const pubPath = join(pubDir, 'approval.pub');
  writeFileSync(pubPath, pubPem, 'utf8');

  const localValuesPath = join(root, 'local-values.json');
  writeFileSync(
    localValuesPath,
    JSON.stringify(
      {
        paths: {
          video_approvals: approvalsDir,
        },
        secret_names: {
          video_studio_approval_key: keyEntryName,
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  // Environment for verification/ordering (NO private key present)
  const envVerify = {
    ...baseEnv,
    AI_WORKSPACE_LOCAL_VALUES: localValuesPath,
    VIDEO_STUDIO_APPROVAL_PUB: pubPath,
  };
  delete envVerify[keyEntryName];

  // Environment for BUILD gate sign (private key injected in memory via env, never written to disk)
  const envSign = {
    ...envVerify,
    [keyEntryName]: privPem,
  };

  return {
    pubPath,
    approvalsDir,
    localValuesPath,
    keyEntryName,
    pubPem,
    privPem,
    envVerify,
    envSign,
  };
}

export function grantSignedBudget(
  filmDir,
  signing,
  {
    gate = 'g1',
    images = 40,
    videos = 10,
    videoSec = 50,
    videoModel = null,
    words = '批准预算',
    packDir = null,
  } = {},
) {
  const reqArgs = ['gate', 'request', '--film', filmDir, '--gate', gate, '--json'];
  if (packDir) reqArgs.push('--pack', packDir);
  if (images !== null && images !== undefined) reqArgs.push('--images', String(images));
  if (videos !== null && videos !== undefined) reqArgs.push('--videos', String(videos));
  if (videoSec !== null && videoSec !== undefined) reqArgs.push('--video-sec', String(videoSec));
  if (videoModel) reqArgs.push('--video-model', videoModel);

  const reqRes = runVs(reqArgs, signing.envVerify);
  if (reqRes.status !== 0) {
    throw new Error(`gate request failed (${reqRes.status}): ${reqRes.stderr || reqRes.stdout}`);
  }
  const reqData = JSON.parse(reqRes.stdout);

  const signRes = runVs(
    [
      'gate',
      'sign',
      '--request',
      reqData.request_path,
      '--decision',
      'pass',
      '--words',
      words,
      '--json',
    ],
    signing.envSign,
  );
  if (signRes.status !== 0) {
    throw new Error(`gate sign failed (${signRes.status}): ${signRes.stderr || signRes.stdout}`);
  }
  return {
    request: reqData,
    signed: JSON.parse(signRes.stdout),
  };
}

export function scanDirForPattern(dirPath, needle) {
  const hits = [];
  const visit = (cur) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile() && statSync(full).size < 2 * 1024 * 1024) {
        const text = readFileSync(full, 'utf8');
        if (text.includes(needle)) hits.push(full);
      }
    }
  };
  visit(dirPath);
  return hits;
}

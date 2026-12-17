import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SKILL_ROOT, writeFixturePreview } from '../helpers.mjs';

const USER_GATES = new Set(['g0', 'g2', 'g3', 'budget']);

export function createTestSigningEnv(root, baseEnv = process.env, { keyEntryName = 'TEST_VS_SIGN_KEY' } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  // Stage an isolated copy of the skill runtime with a test config/approval.pub so
  // production CLI (vs.mjs) never needs --pub or VIDEO_STUDIO_APPROVAL_PUB overrides.
  const sandboxRoot = join(root, 'skill-sandbox');
  mkdirSync(join(sandboxRoot, 'config'), { recursive: true });
  cpSync(join(SKILL_ROOT, 'scripts'), join(sandboxRoot, 'scripts'), { recursive: true });
  if (existsSync(join(SKILL_ROOT, 'templates'))) {
    cpSync(join(SKILL_ROOT, 'templates'), join(sandboxRoot, 'templates'), { recursive: true });
  }

  cpSync(join(SKILL_ROOT, 'config', 'budget.default.json'), join(sandboxRoot, 'config', 'budget.default.json'));

  const pubPath = join(sandboxRoot, 'config', 'approval.pub');
  writeFileSync(pubPath, pubPem, 'utf8');
  const vsBin = join(sandboxRoot, 'scripts', 'vs.mjs');

  const approvalsDir = join(root, 'video-approvals');
  mkdirSync(approvalsDir, { recursive: true });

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

  // Environment for verification/ordering (NO private key present, NO pubkey env override)
  const envVerify = {
    ...baseEnv,
    AI_WORKSPACE_LOCAL_VALUES: localValuesPath,
  };
  delete envVerify[keyEntryName];
  delete envVerify.VIDEO_STUDIO_APPROVAL_PUB;

  // Environment for BUILD gate sign (private key injected in memory via env, never written to disk)
  const envSign = {
    ...envVerify,
    [keyEntryName]: privPem,
  };

  function runSandboxVs(args, env = envVerify) {
    return spawnSync(process.execPath, [vsBin, ...args], {
      cwd: sandboxRoot,
      env,
      encoding: 'utf8',
    });
  }

  return {
    sandboxRoot,
    vsBin,
    pubPath,
    approvalsDir,
    localValuesPath,
    keyEntryName,
    pubPem,
    privPem,
    envVerify,
    envSign,
    runVs: runSandboxVs,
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
  else if (USER_GATES.has(gate)) reqArgs.push('--file', writeFixturePreview(filmDir));
  if (images !== null && images !== undefined) reqArgs.push('--images', String(images));
  if (videos !== null && videos !== undefined) reqArgs.push('--videos', String(videos));
  if (videoSec !== null && videoSec !== undefined) reqArgs.push('--video-sec', String(videoSec));
  if (videoModel) reqArgs.push('--video-model', videoModel);

  const reqRes = signing.runVs(reqArgs, signing.envVerify);
  if (reqRes.status !== 0) {
    throw new Error(`gate request failed (${reqRes.status}): ${reqRes.stderr || reqRes.stdout}`);
  }
  const reqData = JSON.parse(reqRes.stdout);

  const signRes = signing.runVs(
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

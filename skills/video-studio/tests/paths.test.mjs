import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  resolveDirectorDeviceId,
  newFilmPath,
  resolveStateDir,
  resolveVideoApprovalsDir,
  resolveVideoLibraryDir,
} from '../scripts/lib/paths.mjs';
import { createTempEnv } from './fixtures/helpers.mjs';

test('SC10 env vars override local-values.json; missing keys throw naming the exact key', () => {
  const tmp = createTempEnv('vs-paths-');
  try {
    const cfgPath = join(tmp.root, 'local-values.json');
    writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          paths: {
            video_library: join(tmp.root, 'cfg-lib'),
            video_approvals: join(tmp.root, 'cfg-approvals'),
          },
          device_ids: {
            'm4-pro': 'cfg-device-id',
          },
        },
        null,
        2,
      ),
    );

    // 1. Reads from local-values.json when env vars unset
    const baseEnv = {
      HOME: tmp.root,
      AI_WORKSPACE_LOCAL_VALUES: cfgPath,
    };
    assert.equal(resolveVideoLibraryDir({ env: baseEnv }), resolve(join(tmp.root, 'cfg-lib')));
    assert.equal(resolveVideoApprovalsDir({ env: baseEnv }), resolve(join(tmp.root, 'cfg-approvals')));
    assert.equal(resolveDirectorDeviceId({ env: baseEnv }), 'cfg-device-id');

    // 2. Env vars take precedence over local-values.json
    const envOverride = {
      ...baseEnv,
      VIDEO_STUDIO_LIB_DIR: join(tmp.root, 'env-lib'),
      VIDEO_STUDIO_APPROVALS_DIR: join(tmp.root, 'env-approvals'),
    };
    assert.equal(resolveVideoLibraryDir({ env: envOverride }), resolve(join(tmp.root, 'env-lib')));
    assert.equal(resolveVideoApprovalsDir({ env: envOverride }), resolve(join(tmp.root, 'env-approvals')));

    // 3. Missing paths.video_library without env throws and names paths.video_library
    const partialCfg = join(tmp.root, 'partial-local-values.json');
    writeFileSync(partialCfg, JSON.stringify({ paths: {} }), 'utf8');
    const partialEnv = { HOME: tmp.root, AI_WORKSPACE_LOCAL_VALUES: partialCfg };

    assert.throws(
      () => resolveVideoLibraryDir({ env: partialEnv }),
      (err) => err.message.includes('paths.video_library'),
    );

    // 4. Missing paths.video_approvals without env throws and names paths.video_approvals
    assert.throws(
      () => resolveVideoApprovalsDir({ env: partialEnv }),
      (err) => err.message.includes('paths.video_approvals'),
    );

    // 5. Missing config file altogether still names the missing key
    const missingEnv = { HOME: tmp.root, AI_WORKSPACE_LOCAL_VALUES: join(tmp.root, 'missing.json') };
    assert.throws(
      () => resolveVideoLibraryDir({ env: missingEnv }),
      (err) => err.message.includes('paths.video_library'),
    );
    assert.throws(
      () => resolveVideoApprovalsDir({ env: missingEnv }),
      (err) => err.message.includes('paths.video_approvals'),
    );
  } finally {
    tmp.cleanup();
  }
});

test('SC11 default state dir is ~/.local/state/video-studio and respects VIDEO_STUDIO_STATE_DIR', () => {
  const tmp = createTempEnv('vs-state-');
  try {
    const defDir = resolveStateDir({ env: { HOME: tmp.root } });
    assert.equal(defDir, join(tmp.root, '.local', 'state', 'video-studio'));
    assert.equal(defDir.includes('.claude'), false);

    const customDir = join(tmp.root, 'custom-state');
    assert.equal(
      resolveStateDir({ env: { HOME: tmp.root, VIDEO_STUDIO_STATE_DIR: customDir } }),
      resolve(customDir),
    );
  } finally {
    tmp.cleanup();
  }
});

test('片子路径拒绝越界和软链接', t => {
  const tmp = createTempEnv();
  t.after(tmp.cleanup);
  mkdirSync(join(tmp.root, 'films'));
  for (const code of ['', '..', '../other', 'a/b']) assert.throws(() => newFilmPath(tmp.root, code));
  symlinkSync(tmp.root, join(tmp.stateDir, 'films'), 'dir');
  assert.throws(() => newFilmPath(tmp.stateDir, 'T01'));
});

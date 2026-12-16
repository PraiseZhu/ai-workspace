import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectRuntimeReferences } from '../scripts/runtime-references.mjs';

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'runtime-reference-test-'));
  roots.push(root);
  const worktree = join(root, 'worktree');
  mkdirSync(worktree);
  const file = join(root, 'runtime.json');
  const config = { runtimeReferences: [{ file, fields: ['skill.path'] }] };
  const write = path => writeFileSync(file, JSON.stringify({ skill: { path }, ignored: { secret: 'not-for-diagnostics' } }));
  return { root, worktree, file, config, write };
}

describe('explicit runtime dependency references', () => {
  it('protects equal, descendant and ancestor dependencies without prefix collisions', () => {
    const sample = fixture();
    for (const path of [sample.worktree, join(sample.worktree, 'scripts', 'run.mjs'), sample.root]) {
      sample.write(path);
      expect(inspectRuntimeReferences([sample.worktree], sample.config)).toMatchObject({ ok: true, referenced: true });
    }
    sample.write(`${sample.worktree}-other`);
    expect(inspectRuntimeReferences([sample.worktree], sample.config)).toEqual({ ok: true, referenced: false });
  });

  it('resolves aliases and missing descendants through the existing parent', () => {
    const sample = fixture();
    const alias = join(sample.root, 'alias');
    symlinkSync(sample.worktree, alias, 'dir');
    sample.write(join(alias, 'scripts', 'missing.mjs'));
    expect(inspectRuntimeReferences([sample.worktree], sample.config)).toMatchObject({ ok: true, referenced: true });
  });

  it('retains an original path reference after the worktree has been reserved elsewhere', () => {
    const sample = fixture();
    sample.write(join(sample.worktree, 'SKILL.md'));
    rmSync(sample.worktree, { recursive: true });
    expect(inspectRuntimeReferences([sample.worktree, join(sample.root, 'reserved')], sample.config)).toMatchObject({ ok: true, referenced: true });
  });

  it('fails closed on absent, malformed, missing-field and nonabsolute references without exposing values', () => {
    const sample = fixture();
    expect(inspectRuntimeReferences([sample.worktree], sample.config).ok).toBe(false);
    for (const contents of ['not-for-diagnostics', '{}', '{"skill":{"path":null}}', '{"skill":{"path":"relative"}}']) {
      writeFileSync(sample.file, contents);
      const result = inspectRuntimeReferences([sample.worktree], sample.config);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(contents);
    }
  });

  it('rejects invalid registrations but permits an omitted or empty list', () => {
    const sample = fixture();
    sample.write(sample.worktree);
    for (const runtimeReferences of [null, {}, [{ file: sample.file, fields: [] }], [{ file: sample.file, fields: ['__proto__.path'] }], [{ file: 'relative.json', fields: ['skill.path'] }]]) {
      expect(inspectRuntimeReferences([sample.worktree], { runtimeReferences }).ok).toBe(false);
    }
    expect(inspectRuntimeReferences([sample.worktree], {})).toEqual({ ok: true, referenced: false });
    expect(inspectRuntimeReferences([sample.worktree], { runtimeReferences: [] })).toEqual({ ok: true, referenced: false });
  });

  it('rejects oversized, directory and symlink configuration files', () => {
    const sample = fixture();
    writeFileSync(sample.file, ' '.repeat(1024 * 1024 + 1));
    expect(inspectRuntimeReferences([sample.worktree], sample.config).ok).toBe(false);
    writeFileSync(sample.file, Buffer.concat([Buffer.from('{"skill":{"path":"/'), Buffer.from([255]), Buffer.from('"}}')]));
    expect(inspectRuntimeReferences([sample.worktree], sample.config).ok).toBe(false);
    rmSync(sample.file);
    mkdirSync(sample.file);
    expect(inspectRuntimeReferences([sample.worktree], sample.config).ok).toBe(false);
    rmSync(sample.file, { recursive: true });
    const realConfig = join(sample.root, 'real.json');
    writeFileSync(realConfig, JSON.stringify({ skill: { path: sample.worktree } }));
    symlinkSync(realConfig, sample.file);
    expect(inspectRuntimeReferences([sample.worktree], sample.config).ok).toBe(false);
  });

  it('rechecks changed references rather than caching a previously unreferenced result', () => {
    const sample = fixture();
    sample.write(join(sample.root, 'other'));
    expect(inspectRuntimeReferences([sample.worktree], sample.config).referenced).toBe(false);
    sample.write(sample.worktree);
    expect(inspectRuntimeReferences([sample.worktree], sample.config).referenced).toBe(true);
  });

  it('validates every registered file and every explicit field', () => {
    const sample = fixture();
    sample.write(sample.worktree);
    sample.config.runtimeReferences[0].fields.push('missing.path');
    expect(inspectRuntimeReferences([sample.worktree], sample.config).ok).toBe(false);
    sample.config.runtimeReferences[0].fields.pop();
    sample.config.runtimeReferences.push({ file: join(sample.root, 'absent.json'), fields: ['skill.path'] });
    expect(inspectRuntimeReferences([sample.worktree], sample.config).ok).toBe(false);
  });
});

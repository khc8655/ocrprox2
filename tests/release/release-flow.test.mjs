import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { releasePlan, verifyCandidate } from '../../scripts/release-plan.mjs';
import { verifyReleaseAssets } from '../../scripts/verify-release-assets.mjs';

const baseline = 'v20261208-03';
const candidate = 'v20261208-04';
const mainGo = (version, semver, other = '') => `package main
var (
  version = "${version}"
  AppVersion = "${semver}"
  ${other}
)
`;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'llmproxy-release-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function repository(t) {
  const cwd = fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
  function commit(files) {
    for (const [path, data] of Object.entries(files)) {
      const dest = join(cwd, path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, data);
    }
    git('add', '-A');
    git('-c', 'user.name=Release test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  }
  git('init', '-q');
  const previous = commit({
    'version.json': JSON.stringify({ version: baseline, semver: '3.6.15' }),
    'cmd/llmproxy/main.go': mainGo(baseline, '3.6.15'),
    'edgeone-hub/lib/generated-version.js': 'version 15',
    'edge-functions/_hub/lib/generated-version.js': 'version 15',
    'shared/admin/css/app.css': 'body { color: red; }',
  });
  git('tag', baseline);
  return { commit, cwd, git, previous };
}

const releaseFiles = {
  'version.json': JSON.stringify({ version: candidate, semver: '3.6.16' }),
  'cmd/llmproxy/main.go': mainGo(candidate, '3.6.16'),
  'edgeone-hub/lib/generated-version.js': 'version 16',
  'edge-functions/_hub/lib/generated-version.js': 'version 16',
};

test('CSS and built UI assets plus version bumps select the UI gate', (t) => {
  const { commit, cwd, previous } = repository(t);
  const head = commit({ ...releaseFiles, 'shared/admin/css/app.css': 'body { color: blue; }',
    'admin/index.html': '<html>', 'internal/admin/assets/index.html': '<html>' });
  const plan = releasePlan(baseline, head, cwd);
  assert.equal(plan.scope, 'ui');
  assert.equal(plan.baseline, previous);
  assert.equal(plan.commit, head);
  assert.equal(plan.version, candidate);
  assert.doesNotThrow(() => verifyCandidate(plan));
  assert.throws(() => verifyCandidate({ ...plan, version: baseline }), /newer/);
});

test('earlier runtime work still selects full gates after a CSS-only last commit', (t) => {
  const { commit, cwd, git } = repository(t);
  const runtime = commit({ 'internal/scheduler/retry.go': 'package scheduler' });
  git('tag', 'v20261208-99', runtime); // A tag without a published Release is not the baseline.
  const head = commit({ ...releaseFiles, 'shared/admin/css/app.css': 'body { color: blue; }' });
  assert.equal(releasePlan(runtime, head, cwd).scope, 'ui');
  assert.equal(releasePlan(baseline, head, cwd).scope, 'full');
});

test('controller JS gets contract checks and runtime edits in main.go get full checks', (t) => {
  const { commit, cwd } = repository(t);
  const head = commit({ ...releaseFiles, 'shared/admin/js/pages/settings.js': 'export {};' });
  assert.equal(releasePlan(baseline, head, cwd).scope, 'admin');
  const runtime = commit({ 'cmd/llmproxy/main.go': mainGo(candidate, '3.6.16', 'limit = 3') });
  assert.equal(releasePlan(baseline, runtime, cwd).scope, 'full');
});

test('only admin and full gates block on a failing canonical test:t1', (t) => {
  const cwd = fixture(t);
  const files = {
    'version.json': JSON.stringify({ version: candidate, semver: '3.6.16', release_date: '2026-12-08',
      commit: 'fixture', title: 'fixture', changelog: ['fixture'] }),
    'cmd/llmproxy/main.go': mainGo(candidate, '3.6.16'),
    'CHANGELOG.md': `[${candidate}]`,
    'THIRD_PARTY_NOTICES': 'yetone/magpie MIT License',
    'shared/presets/catalog.json': '{}',
    'shared/presets/build-catalog.mjs': '',
    'shared/admin/dist/index.html': '<html>',
    'shared/admin/build.mjs': '',
    'internal/admin/assets/index.html': '<html>',
    // The old hand-picked subset is green; a separately registered T1 check fails.
    'tests/t1_contracts/verify_contracts.test.mjs': '',
    'scripts/model-catalog/build-catalog.test.mjs': '',
    'package.json': JSON.stringify({ scripts: { 'test:t1': 'node fixture-t1.mjs' } }),
    'fixture-t1.mjs': "console.error('fixture T1 was executed'); process.exit(1);",
  };
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), data);
  }
  // The verifier resolves the project root relative to scripts/.
  const verifier = join(cwd, 'scripts', 'verify-release.mjs');
  copyFileSync(new URL('../../scripts/verify-release.mjs', import.meta.url), verifier);
  // Stub G2's Go compile only, so this test exercises gates without compiling or running G5.
  mkdirSync(join(cwd, 'bin'));
  writeFileSync(join(cwd, 'bin/go'), '#!/bin/sh\n[ "$1" = build ]\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${join(cwd, 'bin')}:${process.env.PATH}` };
  delete env.NODE_TEST_CONTEXT; // Run as a standalone CLI, not a nested node:test runner.
  for (const scope of ['ui', 'admin', 'full']) {
    const run = spawnSync(process.execPath, [verifier, `--scope=${scope}`], {
      cwd, env, encoding: 'utf8',
    });
    assert.equal(run.status, scope === 'ui' ? 0 : 1, run.stderr);
    if (scope === 'ui') assert.doesNotMatch(run.stderr, /fixture T1 was executed/);
    else {
      assert.match(run.stderr, /fixture T1 was executed/);
      assert.match(run.stderr, /G3 & G4 FAILED/);
    }
  }
});

test('authentication, Hub API, shared schema, and unknown tooling changes get full gates', async (t) => {
  for (const path of ['shared/admin/js/host.js', 'edgeone-hub/api/config.js', 'shared/config/settings.schema.json', '.github/workflows/ci.yml']) {
    await t.test(path, (subtest) => {
      const { commit, cwd } = repository(subtest);
      const head = commit({ [path]: 'fixture' });
      assert.equal(releasePlan(baseline, head, cwd).scope, 'full');
    });
  }
});

test('documentation and generated release metadata alone leave the application unchanged', (t) => {
  const { commit, cwd } = repository(t);
  const head = commit({ ...releaseFiles, 'docs/UI_DESIGN_SPEC.md': '# UI' });
  assert.equal(releasePlan(baseline, head, cwd).scope, 'none');
});

test('a baseline outside candidate history fails instead of allowing a light check', (t) => {
  const { commit, cwd, git, previous } = repository(t);
  const other = commit({ 'README.md': 'other' });
  git('checkout', '-qb', 'candidate', previous);
  const head = commit(releaseFiles);
  assert.throws(() => releasePlan(other, head, cwd), /merge-base/);
});

test('promotion rejects missing or modified binaries, incorrect architecture, and incomplete checksums', (t) => {
  const dir = fixture(t);
  const entries = [['llmproxy-linux-amd64', 62], ['llmproxy-linux-arm64', 183]];
  const sums = entries.map(([name, machine]) => {
    const elf = Buffer.alloc(64);
    elf.writeUInt32BE(0x7f454c46, 0);
    elf[4] = 2;
    elf[5] = 1;
    elf.writeUInt16LE(machine, 18);
    writeFileSync(join(dir, name), elf);
    return `${createHash('sha256').update(elf).digest('hex')}  ${name}`;
  });
  const manifest = join(dir, 'SHA256SUMS');
  const amd64 = join(dir, entries[0][0]);
  const arm64 = join(dir, entries[1][0]);
  writeFileSync(manifest, sums.join('\n') + '\n');
  assert.doesNotThrow(() => verifyReleaseAssets(dir));
  writeFileSync(manifest, sums[0] + '\n');
  assert.throws(() => verifyReleaseAssets(dir), /SHA256SUMS/);
  writeFileSync(manifest, sums.join('\n') + '\n');
  const data = Buffer.alloc(64);
  data.writeUInt32BE(0x7f454c46, 0);
  data[4] = 2;
  data[5] = 1;
  data.writeUInt16LE(62, 18);
  data[63] = 1;
  writeFileSync(amd64, data);
  assert.throws(() => verifyReleaseAssets(dir), /SHA256SUMS/);
  writeFileSync(arm64, data);
  assert.throws(() => verifyReleaseAssets(dir), /wrong ELF architecture/);
  rmSync(arm64);
  assert.throws(() => verifyReleaseAssets(dir), /ENOENT/);
});

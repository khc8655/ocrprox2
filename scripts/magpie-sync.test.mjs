import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const hash = (text) => createHash('sha256').update(text).digest('hex');

test('Magpie sync plans first and verifies the candidate before advancing the baseline', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'magpie-sync-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const upstream = join(root, 'upstream');
  for (const path of [upstream, join(root, 'docs'), join(root, 'scripts')]) mkdirSync(path);
  const git = (...args) => execFileSync('git', args, { cwd: upstream, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'user.name', 'Fixture');
  for (const f of ['a', 'b']) writeFileSync(join(upstream, f), 'upstream old\n');
  git('add', 'a', 'b');
  git('commit', '-qm', 'baseline');
  const base = git('rev-parse', 'HEAD');
  for (const f of ['a', 'b']) writeFileSync(join(upstream, f), 'upstream new\n');
  git('commit', '-qam', 'candidate');
  const candidate = git('rev-parse', 'HEAD');

  const manifest = join(root, 'docs', 'magpie-baseline.json');
  const script = join(root, 'scripts', 'magpie-sync.mjs');
  copyFileSync(new URL('./magpie-sync.mjs', import.meta.url), script);
  const files = ['a', 'b'].map((f) => ({
    ours: f,
    upstream: f,
    sha256: hash('local old\n'),
    rewrite_module: true,
  }));
  writeFileSync(manifest, JSON.stringify({
    upstream_module: 'upstream', our_module: 'local',
    reference_commit: base, reference_release: 'baseline',
    verbatim: files, verbatim_manual: [], adapted: [], semantic: [],
  }));
  for (const f of ['a', 'b']) writeFileSync(join(root, f), 'local old\n');
  const run = (command, ...args) => spawnSync(process.execPath,
    [script, command, '--offline', '--cache', join(upstream, '.git'), '--ref', candidate, ...args],
    { encoding: 'utf8' });

  const report = run('check', '--json');
  assert.equal(report.status, 1, report.stderr);
  assert.equal(JSON.parse(report.stdout).ref, candidate);
  assert.ok(JSON.parse(report.stdout).verbatim.every((f) => !f.same && !f.localEdited));

  const refused = run('rebaseline');
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /本地文件与目标版本不一致/);
  assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).reference_commit, base);

  const preview = run('apply', '--dry-run');
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /将更新 a/);
  assert.equal(readFileSync(join(root, 'a'), 'utf8'), 'local old\n');

  writeFileSync(join(root, 'b'), 'local customization\n');
  const conflict = run('apply');
  assert.equal(conflict.status, 1);
  assert.equal(readFileSync(join(root, 'a'), 'utf8'), 'local old\n');
  assert.equal(readFileSync(join(root, 'b'), 'utf8'), 'local customization\n');

  writeFileSync(join(root, 'b'), 'local old\n');
  assert.equal(run('apply').status, 0);
  assert.equal(readFileSync(join(root, 'a'), 'utf8'), 'local new\n');
  const pin = run('rebaseline');
  assert.equal(pin.status, 0, pin.stderr);
  const pinned = JSON.parse(readFileSync(manifest, 'utf8'));
  assert.equal(pinned.reference_commit, candidate);
  assert.equal(pinned.reference_date, git('show', '-s', '--format=%cs', candidate));
  assert.equal(pinned.verbatim[0].sha256, hash('local new\n'));
  assert.equal(run('check', '--json').status, 0);
  const rewind = run('apply', '--ref', base);
  assert.equal(rewind.status, 2);
  assert.match(rewind.stderr, /目标不是当前基线的后续提交/);

  writeFileSync(join(upstream, 'new_test'), 'new upstream package file\n');
  git('add', 'new_test');
  git('commit', '-qm', 'unmapped package file');
  const later = git('rev-parse', 'HEAD');
  const review = run('check', '--ref', later, '--json');
  assert.equal(review.status, 1, review.stderr);
  assert.deepEqual(JSON.parse(review.stdout).untrackedVerbatimPaths, ['new_test']);
  for (const flag of ['--dry-run', '--force']) {
    const blocked = run('apply', '--ref', later, flag);
    assert.equal(blocked.status, 1, blocked.stderr);
    assert.match(blocked.stdout, /先审查并登记新路径/);
    assert.equal(readFileSync(join(root, 'a'), 'utf8'), 'local new\n');
  }
  const untracked = run('rebaseline', '--ref', later);
  assert.equal(untracked.status, 2);
  assert.match(untracked.stderr, /先审查并登记新路径/);

  const unpinned = spawnSync(process.execPath, [script, 'apply'], { encoding: 'utf8' });
  assert.equal(unpinned.status, 2);
  assert.match(unpinned.stderr, /显式指定/);
  git('tag', 'v0.1.1', later);
  for (const nonPin of ['HEAD', later.slice(0, 9), 'v0.1.1']) {
    for (const command of ['apply', 'rebaseline']) {
      const rejected = run(command, '--ref', nonPin);
      assert.equal(rejected.status, 2);
      assert.match(rejected.stderr, /完整提交 SHA/);
    }
  }

  // An independent review cursor is allowed to lag or lead the copy baseline.
  // One commit can touch several groups but must count once; unrelated commits
  // are visible through the range count, not misrepresented as reviewed ports.
  const tracked = JSON.parse(readFileSync(manifest, 'utf8'));
  tracked.go_review = { reviewed_through: base, groups: { routing: ['a'], 'multi-key': ['b'] },
    pending: [{ sha: base, reason: 'needs provider sample' }] };
  writeFileSync(manifest, JSON.stringify(tracked));
  const reviewed = run('review-go', '--ref', later, '--json');
  assert.equal(reviewed.status, 0, reviewed.stderr);
  const parsed = JSON.parse(reviewed.stdout);
  assert.equal(parsed.from, base);
  assert.equal(parsed.ref, later);
  assert.deepEqual([parsed.total, parsed.matched, parsed.outside], [2, 1, 1]);
  assert.deepEqual(parsed.candidates[0].groups, ['routing', 'multi-key']);
  assert.equal(parsed.candidates[0].sha, candidate);
  assert.deepEqual(parsed.unresolved, tracked.go_review.pending);
  const replay = run('review-go', '--from', candidate, '--ref', later, '--json');
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout).matched, 0);
  assert.equal(JSON.parse(readFileSync(manifest, 'utf8')).go_review.reviewed_through, base);
});

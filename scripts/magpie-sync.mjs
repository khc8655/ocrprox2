#!/usr/bin/env node
/**
 * scripts/magpie-sync.mjs
 *
 * Tracks the code this repository vendored from yetone/magpie — which is a
 * moving target: upstream ships hundreds of releases a week. The mapping and
 * the pinned baseline live in docs/magpie-baseline.json; the reasoning and the
 * manual procedure live in docs/MAGPIE_UPSTREAM_SYNC.md.
 *
 *   node scripts/magpie-sync.mjs check        # what did upstream change since the baseline?
 *   node scripts/magpie-sync.mjs apply --ref <sha>       # copy the verbatim set from a reviewed target
 *   node scripts/magpie-sync.mjs rebaseline --ref <sha>  # verify and pin a reviewed target
 *   node scripts/magpie-sync.mjs baseline     # show what is pinned right now
 *
 * Flags: --ref <sha|branch|tag> (default: upstream HEAD), --cache <dir>,
 *        --force (apply over locally edited files), --dry-run (apply preview),
 *        --offline (existing cache only), --json (check report).
 *
 * `check` exits 1 when the verbatim set drifted from the baseline or upstream
 * moved under it — that is a real signal, not a build failure. It is deliberately
 * not wired into verify:release.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(__dirname, '..');
const baselinePath = join(projectRoot, 'docs', 'magpie-baseline.json');

const colors = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  dim: '\x1b[2m',
};

function header(title) {
  console.log(`\n${colors.bold}${colors.cyan}▶ ${title}${colors.reset}`);
}

function parseArgs(argv) {
  const args = { command: 'check', ref: '', cache: join(homedir(), '.cache', 'llmproxy2', 'magpie.git'), force: false, json: false, dryRun: false, offline: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ref' || a === '--cache' || a === '--from') {
      const value = argv[++i];
      if (!value || value.startsWith('-')) throw new Error(a + ' 需要参数');
      args[a.slice(2)] = value;
    }
    else if (a === '--force') args.force = true;
    else if (a === '--json') args.json = true;
    else if (a === '--offline') args.offline = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a.startsWith('-') && a !== '-h' && a !== '--help') throw new Error('未知选项：' + a);
    else if (a === '-h' || a === '--help') args.command = 'help';
    else rest.push(a);
  }
  if (rest.length > 1) throw new Error('只接受一个命令');
  if (rest.length) args.command = rest[0];
  if (args.dryRun && args.command !== 'apply') throw new Error('--dry-run 只用于 apply');
  if (args.json && !['check', 'review-go'].includes(args.command)) throw new Error('--json 只用于 check / review-go');
  if (args.from && args.command !== 'review-go') throw new Error('--from 只用于 review-go 回放，不改变 A 类基线');
  if (args.force && args.command !== 'apply') throw new Error('--force 只用于 apply');
  if (['apply', 'rebaseline'].includes(args.command) && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(args.ref)) {
    throw new Error(args.command + ' 必须显式指定审核过的完整提交 SHA，不接受 tag、分支或缩写');
  }
  return args;
}

function git(cwd, args, opts = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
}

function gitBuffer(cwd, args) {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function rewriteModule(text, baseline) {
  return text.split(baseline.upstream_module).join(baseline.our_module);
}

/** Bare partial clone: full commit history, no blobs until a path is asked for (~22 MiB). */
function ensureCache(baseline, cache, offline) {
  if (offline) {
    if (!existsSync(join(cache, 'HEAD'))) throw new Error('离线缓存不存在：' + cache);
    // A partial clone can fetch missing blobs implicitly. Disable that in offline mode.
    process.env.GIT_NO_LAZY_FETCH = '1';
    process.env.GIT_ALLOW_PROTOCOL = '';
    return cache;
  }
  if (!existsSync(join(cache, 'HEAD'))) {
    header(`首次准备上游镜像 ${cache}`);
    mkdirSync(dirname(cache), { recursive: true });
    git(projectRoot, ['clone', '--bare', '--filter=blob:none', baseline.upstream_repo, cache]);
  } else {
    git(cache, ['fetch', '--quiet', 'origin', '+refs/heads/*:refs/heads/*', '--tags']);
  }
  return cache;
}

function resolveRef(cache, ref, offline) {
  if (!ref) return git(cache, ['rev-parse', 'HEAD']).trim();
  // A branch or tag name that already exists locally wins; otherwise ask the remote.
  try {
    return git(cache, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
  } catch {
    if (offline) throw new Error('离线缓存没有 ref：' + ref);
    git(cache, ['fetch', '--quiet', 'origin', ref]);
    return git(cache, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']).trim();
  }
}

function upstreamFile(cache, commit, path) {
  try {
    return gitBuffer(cache, ['show', commit + ':' + path]);
  } catch {
    throw new Error('无法读取上游文件 ' + path + '；请确认目标路径存在，离线时先联网预热缓存');
  }
}

function comparison(args) {
  const cache = ensureCache(baseline, args.cache, args.offline);
  const ref = resolveRef(cache, args.ref, args.offline);
  try {
    git(cache, ['merge-base', '--is-ancestor', baseline.reference_commit, ref]);
  } catch {
    throw new Error('目标不是当前基线的后续提交，或缓存缺少基线历史；停止同步');
  }
  return { cache, ref };
}

function upstreamCopy(cache, commit, file) {
  const buf = upstreamFile(cache, commit, file.upstream);
  return file.rewrite_module ? Buffer.from(rewriteModule(buf.toString('utf8'), baseline)) : buf;
}

function commitList(cache, from, to, paths) {
  const out = git(cache, ['log', '--format=%h %ci %s', from + '..' + to, '--', ...paths]);
  return out.split('\n').filter(Boolean);
}

function untrackedVerbatimPaths(cache, ref) {
  const mapped = new Set([...baseline.verbatim, ...baseline.verbatim_manual].map((f) => f.upstream));
  const dirs = [...new Set([...mapped].map((path) => dirname(path)))];
  if (!dirs.length) return [];
  const scope = dirs.includes('.') ? [] : ['--', ...dirs];
  return git(cache, ['ls-tree', '-r', '-z', '--name-only', ref, ...scope])
    .split('\0').filter((path) => path && !mapped.has(path));
}

function reloadBaseline() {
  return JSON.parse(readFileSync(baselinePath, 'utf8'));
}

function localHash(rel) {
  const p = join(projectRoot, rel);
  if (!existsSync(p)) return '';
  return sha256(readFileSync(p));
}

const baseline = reloadBaseline();

// ---------------------------------------------------------------------------
// check
// ---------------------------------------------------------------------------
function cmdCheck(args) {
  const { cache, ref } = comparison(args);
  const refRelease = (() => {
    try {
      return git(cache, ['describe', '--tags', '--always', ref]).trim();
    } catch {
      return ref.slice(0, 8);
    }
  })();

  header('基线');
  console.log(`  上游 ${baseline.upstream_repo}`);
  console.log(`  基线 ${baseline.reference_commit.slice(0, 8)} (${baseline.reference_release}, 核对于 ${baseline.verified_at})`);
  console.log(`  目标 ${ref.slice(0, 8)} (${refRelease})`);

  const report = { ref, refRelease, verbatim: [], adapted: [], semantic: [], baseline: baseline.reference_commit };
  let drift = 0;

  header('A 类 · 逐字节搬运（应完全一致）');
  for (const f of baseline.verbatim) {
    const want = upstreamCopy(cache, ref, f);
    const got = existsSync(join(projectRoot, f.ours)) ? readFileSync(join(projectRoot, f.ours)) : Buffer.alloc(0);
    const localEdited = f.sha256 && localHash(f.ours) !== f.sha256;
    const same = got.length === want.length && sha256(got) === sha256(want);
    const failed = !same || localEdited;
    if (failed) drift++;
    const state = same ? `${colors.green}一致${colors.reset}` : `${colors.red}不一致${colors.reset}`;
    const note = localEdited ? `${colors.yellow} 本地已改(基线哈希不符)${colors.reset}` : '';
    console.log(`  ${failed ? '✖' : '✔'} ${f.ours.padEnd(44)} ${state}${note}`);
    if (!same) {
      const upLines = want.toString('utf8').split('\n').length;
      const ourLines = got.toString('utf8').split('\n').length;
      console.log(`      ${colors.dim}上游 ${upLines} 行 / 本地 ${ourLines} 行${colors.reset}`);
    }
    report.verbatim.push({ file: f.ours, same, localEdited });
  }
  for (const f of baseline.verbatim_manual) {
    const localEdited = f.sha256 && localHash(f.ours) !== f.sha256;
    console.log(`  ${localEdited ? '!' : '·'} ${f.ours.padEnd(44)} ${colors.dim}手工维护（${f.note}）${colors.reset}`);
    report.verbatim.push({ file: f.ours, manual: true, localEdited: Boolean(localEdited) });
  }

  header('上游自基线以来动过我们的哪些文件');
  const verbatimPaths = [...new Set([...baseline.verbatim, ...baseline.verbatim_manual].map((f) => f.upstream))];
  const verbatimCommits = commitList(cache, baseline.reference_commit, ref, verbatimPaths);
  if (verbatimCommits.length === 0) {
    console.log('  A 类已登记文件自基线起没有新增提交。');
  } else {
    console.log('  A 类已登记文件的相关提交（含手工维护项）：');
    verbatimCommits.forEach((c) => console.log('      ' + c));
  }
  report.verbatimCommits = verbatimCommits;
  report.untrackedVerbatimPaths = untrackedVerbatimPaths(cache, ref);
  for (const path of report.untrackedVerbatimPaths) {
    console.log('  ! A 类包内有未登记文件，需判断是否跟进：' + path);
    drift++;
  }

  header('B 类 · 搬运后本地改造（上游 diff 需人工判断是否合并）');
  for (const f of baseline.adapted) {
    const commits = commitList(cache, baseline.reference_commit, ref, f.upstream);
    console.log(`  ${commits.length ? '◆' : '·'} ${f.ours}  ${colors.dim}<- ${f.upstream.join(', ')}${colors.reset}`);
    if (commits.length) commits.forEach((c) => console.log(`      ${colors.yellow}${c}${colors.reset}`));
    report.adapted.push({ file: f.ours, upstream: f.upstream, commits });
  }

  header('C 类 · 仅对齐语义（读上游提交，改我们自己的实现；禁止整文件拷贝）');
  for (const f of baseline.semantic) {
    const commits = commitList(cache, baseline.reference_commit, ref, f.upstream);
    console.log(`  ${commits.length ? '◆' : '·'} ${f.ours}  ${colors.dim}<- ${f.upstream.join(', ')}${colors.reset}`);
    if (commits.length) commits.slice(0, 8).forEach((c) => console.log(`      ${c}`));
    if (commits.length > 8) console.log(`      ${colors.dim}… 共 ${commits.length} 次${colors.reset}`);
    report.semantic.push({ file: f.ours, upstream: f.upstream, commits });
  }

  header('仅观察 · 设计参考与数据源（不走代码覆盖）');
  report.references = (baseline.references ?? []).map((entry) => {
    const commits = commitList(cache, baseline.reference_commit, ref, entry.upstream);
    console.log('  ' + entry.ours + ' <- ' + entry.upstream.join(', ') + '（' + commits.length + ' 次提交）');
    for (const c of commits.slice(0, 4)) console.log('      ' + c);
    return { ...entry, commits };
  });

  header('结论');
  if (drift === 0) {
    console.log('  A 类无待同步差异。B/C 类和仅观察项仍需按上面的提交人工判断。');
  } else {
    console.log(`  ${colors.red}有 ${drift} 项需要处理${colors.reset}：`);
    console.log('    · 对已登记的 A 类差异：先 apply --ref ' + ref + ' --dry-run，再同步并测试');
    console.log('    · 对未登记的 A 类文件：先人工判断用途与依赖，再登记');
    console.log('    · B 类有上游提交        → 按 docs/MAGPIE_UPSTREAM_SYNC.md §4.3 三路合并');
    console.log('    · C 类有上游提交        → 读提交说明，判断是否需要改我们自己的实现');
  }

  if (args.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  process.exitCode = drift === 0 ? 0 : 1;
}

// Path filters nominate commits for human review; neither a match nor a clean
// A-class check is authority to copy routing, session or accounting code.
function cmdReviewGo(args) {
  if (!args.ref) throw new Error('review-go 必须显式指定目标 --ref');
  const track = baseline.go_review;
  if (!Object.keys(track?.groups ?? {}).length) throw new Error('清单缺少 Go 审查组');
  const cache = ensureCache(baseline, args.cache, args.offline);
  const from = resolveRef(cache, args.from || track.reviewed_through || baseline.reference_commit, args.offline);
  const ref = resolveRef(cache, args.ref, args.offline);
  git(cache, ['merge-base', '--is-ancestor', from, ref]);
  const range = from + '..' + ref;
  const total = Number(git(cache, ['rev-list', '--count', range]).trim());
  const hits = new Map();
  for (const [group, paths] of Object.entries(track.groups)) {
    const lines = git(cache, ['log', '--full-history', '--format=%H%x09%s', range, '--', ...paths]).trim();
    for (const line of lines ? lines.split('\n') : []) {
      const tab = line.indexOf('\t'), sha = line.slice(0, tab);
      if (!hits.has(sha)) hits.set(sha, { sha, subject: line.slice(tab + 1), groups: [] });
      hits.get(sha).groups.push(group);
    }
  }
  const report = {
    from, ref, total, matched: hits.size, outside: total - hits.size,
    candidates: [...hits.values()], unresolved: track.pending ?? [],
  };
  if (args.json) return process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  console.log('Go 人工移植候选：' + range + '，' + hits.size + '/' + total + ' 笔命中路径。');
  for (const c of report.candidates) console.log('  ' + c.sha + ' [' + c.groups.join(', ') + '] ' + c.subject);
  if (report.outside) console.log('  另有 ' + report.outside + ' 笔在筛选范围外；用 git log --oneline ' + range + ' 补查跨文件实现。');
  for (const c of report.unresolved) console.log('  暂缓（不因推进基线消失）：' + c.sha + ' ' + c.reason);
}

// ---------------------------------------------------------------------------
// apply — only the verbatim set, and only when our copy is untouched since baseline
// ---------------------------------------------------------------------------
function cmdApply(args) {
  const { cache, ref } = comparison(args);
  header((args.dryRun ? '预览 A 类到 ' : '同步 A 类到 ') + ref.slice(0, 8));

  // A newly introduced companion source/test is a review item, not permission
  // to install only half the new package. Force only overrides local drift.
  const untracked = untrackedVerbatimPaths(cache, ref);
  if (untracked.length) {
    console.log('未写入任何文件；先审查并登记新路径：' + untracked.join(', '));
    process.exitCode = 1;
    return;
  }
  // Validate every mapping and load every upstream file before writing anything.
  const plan = baseline.verbatim.map((f) => {
    const want = upstreamCopy(cache, ref, f);
    const hash = localHash(f.ours);
    return { file: f.ours, want, same: hash === sha256(want), localEdited: hash !== f.sha256 };
  });
  const conflicts = plan.filter((p) => p.localEdited && !p.same);
  if (conflicts.length && !args.force) {
    for (const p of conflicts) console.log('  ! ' + p.file + ' 本地有改动或缺失');
    console.log('未写入任何文件；检查差异后再决定是否使用 --force。');
    process.exitCode = 1;
    return;
  }
  for (const p of plan) {
    if (p.same) console.log('  · ' + p.file + ' 已是目标版本');
    else {
      if (!args.dryRun) writeFileSync(join(projectRoot, p.file), p.want);
      console.log('  ' + (args.dryRun ? '将更新 ' : '已更新 ') + p.file);
    }
  }
  console.log('  go test ./internal/steady/ ./internal/lastgood/ ./internal/filelock/');
  console.log('  node scripts/magpie-sync.mjs rebaseline --ref ' + ref);
}

// ---------------------------------------------------------------------------
// rebaseline — pin what we now have
// ---------------------------------------------------------------------------
function cmdRebaseline(args) {
  const { cache, ref } = comparison(args);
  const next = structuredClone(baseline);
  const untracked = untrackedVerbatimPaths(cache, ref);
  if (untracked.length) throw new Error('不能重设基线：先审查并登记新路径：' + untracked.join(', '));
  for (const f of next.verbatim) {
    if (localHash(f.ours) !== sha256(upstreamCopy(cache, ref, f))) {
      throw new Error('不能重设基线：本地文件与目标版本不一致：' + f.ours);
    }
  }
  next.reference_commit = ref;
  next.verified_at = new Date().toISOString().slice(0, 10);
  next.reference_date = git(cache, ['show', '-s', '--format=%cs', ref]).trim();
  try {
    next.reference_release = git(cache, ['describe', '--tags', '--always', ref]).trim();
  } catch {
    next.reference_release = ref.slice(0, 8);
  }
  for (const f of [...next.verbatim, ...next.verbatim_manual]) {
    const h = localHash(f.ours);
    if (!h) throw new Error(`缺少文件 ${f.ours}`);
    f.sha256 = h;
  }
  writeFileSync(baselinePath, JSON.stringify(next, null, 2) + '\n');
  header('基线已更新');
  console.log(`  ${next.reference_commit.slice(0, 8)} (${next.reference_release}) @ ${next.verified_at}`);
  console.log(`  写入 ${baselinePath}`);
  console.log('  同步更新 docs/MAGPIE_UPSTREAM_SYNC.md 的基线与核对结论。');
}

function cmdBaseline() {
  header('当前钉住的上游基线');
  console.log(`  commit  ${baseline.reference_commit}`);
  console.log(`  release ${baseline.reference_release} (${baseline.reference_date})`);
  console.log(`  搬运于  ${baseline.vendored_at}，最后一次核对 ${baseline.verified_at}`);
  console.log(`  A 类 ${baseline.verbatim.length} 个文件 + ${baseline.verbatim_manual.length} 个手工维护`);
  console.log(`  B 类 ${baseline.adapted.length} 个，C 类 ${baseline.semantic.length} 个（见 docs/MAGPIE_UPSTREAM_SYNC.md）`);
}

function cmdHelp() {
  console.log(`用法: node scripts/magpie-sync.mjs <check|review-go|apply|rebaseline|baseline> [--ref <sha|tag>] [--force] [--json]

  check       上游自基线以来的改动 + A 类文件是否仍逐字节一致（默认命令）
  review-go   --ref <目标> [--from <回放起点>] [--json]，只读筛选 Go 路由、多 Key、缓存
  apply       更新 A 类文件；--dry-run 预览；有冲突时整批停止
  rebaseline  确认 A 类与指定 --ref 一致后才刷新基线
  --offline   只使用现有缓存，不联网
  baseline    打印当前基线

详见 docs/MAGPIE_UPSTREAM_SYNC.md`);
}

try {
  const args = parseArgs(process.argv.slice(2));
  switch (args.command) {
    case 'check':
      if (args.json) console.log = (...values) => console.error(...values);
      cmdCheck(args);
      break;
    case 'review-go':
      if (args.json) console.log = (...values) => console.error(...values);
      cmdReviewGo(args);
      break;
    case 'apply':
      cmdApply(args);
      break;
    case 'rebaseline':
      cmdRebaseline(args);
      break;
    case 'baseline':
      cmdBaseline();
      break;
    case 'help':
      cmdHelp();
      break;
    default:
      cmdHelp();
      process.exitCode = 2;
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 2;
}

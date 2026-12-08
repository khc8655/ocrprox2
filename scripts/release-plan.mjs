import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const versionTag = /^v\d{8}-\d{2}$/;
const releaseMetadata = new Set([
  'version.json',
  'edgeone-hub/lib/generated-version.js',
  'edge-functions/_hub/lib/generated-version.js',
]);
const uiFiles = new Set([
  'shared/admin/admin.html',
  'shared/admin/dist/index.html',
  'internal/admin/assets/index.html',
  'admin/index.html',
]);

const versionLine = /^([\t ]*(version|AppVersion)[\t ]*=[\t ]*)"([^"\n]+)"(?=[\t ]*$)/gm;

function withoutVersionValues(source, metadata) {
  return source.replace(versionLine, (line, assignment, name, value) => {
    const expected = name === 'version' ? metadata.version : metadata.semver;
    return value === expected ? `${assignment}""` : line;
  });
}

export function releasePlan(base, head, cwd = process.cwd()) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const baseline = git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`).trim();
  const commit = git('rev-parse', '--verify', '--end-of-options', `${head}^{commit}`).trim();
  git('merge-base', '--is-ancestor', baseline, commit);
  const changes = git('diff', '--no-renames', '--name-status', '-z', baseline, commit, '--')
    .split('\0').slice(0, -1);
  const metadata = JSON.parse(git('show', `${commit}:version.json`));

  let scope = 'none';
  for (let i = 0; i < changes.length; i += 2) {
    const [status, path] = [changes[i], changes[i + 1]];
    if (path.startsWith('docs/') || /^(?:AGENTS|ARCHITECTURE_STANDARDS|CHANGELOG|CLAUDE|README)\.md$/.test(path)) continue;
    if (status === 'M' && releaseMetadata.has(path)) continue;
    if (status === 'M' && path === 'cmd/llmproxy/main.go') {
      const previousMetadata = JSON.parse(git('show', `${baseline}:version.json`));
      const before = withoutVersionValues(git('show', `${baseline}:${path}`), previousMetadata);
      const after = withoutVersionValues(git('show', `${commit}:${path}`), metadata);
      if (before === after) continue;
    }
    if (status !== 'T' && (uiFiles.has(path) || /^shared\/admin\/css\/.*\.css$/.test(path))) {
      if (scope === 'none') scope = 'ui';
    } else if (status !== 'T' && /^shared\/admin\/js\/(?!core\.js$|host\.js$).*\.js$/.test(path)) {
      scope = 'admin';
    } else {
      scope = 'full';
      break;
    }
  }
  return { base, baseline, commit, version: metadata.version, semver: metadata.semver, scope };
}

export function verifyCandidate(plan) {
  if (!versionTag.test(plan.base) || !versionTag.test(plan.version) || plan.version <= plan.base) {
    throw new Error('The candidate version must be newer than the previous published version.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head, mode] = process.argv.slice(2);
  if (!base || !head || (mode && mode !== '--candidate')) {
    throw new Error('Usage: node scripts/release-plan.mjs <base> <head> [--candidate]');
  }
  const plan = releasePlan(base, head);
  if (mode === '--candidate') verifyCandidate(plan);
  console.log(JSON.stringify(plan));
}

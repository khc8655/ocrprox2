import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const binaries = [
  ['llmproxy-linux-amd64', 62],
  ['llmproxy-linux-arm64', 183],
];

export function verifyReleaseAssets(dir, execute = false) {
  const checksums = binaries.map(([name, machine]) => {
    const data = readFileSync(join(dir, name));
    if (data.length < 64 || data.readUInt32BE(0) !== 0x7f454c46 ||
        data[4] !== 2 || data[5] !== 1 || data.readUInt16LE(18) !== machine) {
      throw new Error(`${name} has the wrong ELF architecture`);
    }
    return `${createHash('sha256').update(data).digest('hex')}  ${name}`;
  }).join('\n') + '\n';

  if (readFileSync(join(dir, 'SHA256SUMS'), 'utf8') !== checksums) {
    throw new Error('SHA256SUMS does not match the two release binaries');
  }
  if (execute) {
    const { version, semver, commit } = JSON.parse(readFileSync(join(dir, 'release-plan.json'), 'utf8'));
    const binary = join(dir, binaries[0][0]);
    chmodSync(binary, 0o755);
    const actual = execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim();
    const shortCommit = execFileSync('git', ['rev-parse', '--short', commit], { encoding: 'utf8' }).trim();
    const expected = `llmproxy ${version} (semver ${semver}, commit ${shortCommit})`;
    if (actual !== expected) throw new Error('Linux amd64 binary version does not match the release plan');
    console.log(expected);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, mode] = process.argv.slice(2);
  if (!dir || (mode && mode !== '--execute')) {
    throw new Error('Usage: node scripts/verify-release-assets.mjs <directory> [--execute]');
  }
  verifyReleaseAssets(dir, mode === '--execute');
  console.log('Linux amd64 and arm64 SHA256 checksums verified');
}

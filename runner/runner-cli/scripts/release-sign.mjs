// The release pipeline's signing step. Nothing here runs on a user's machine, and no key is kept in the repository.
//
//   node scripts/release-sign.mjs keygen [--public-out release-key.pub]
//       Makes a release key pair. Prints the secret key ONCE: put it in the pipeline's secret store as
//       KRAMA_RELEASE_SIGNING_KEY and nowhere else. The public key is written to the file and goes into
//       src/update/release-key.ts (and the install script template) by a reviewed change.
//
//   KRAMA_RELEASE_SIGNING_KEY=... node scripts/release-sign.mjs sign --dir dist-pkg --version 1.4.0 [--channel stable|beta]
//       Writes release.json (the manifest: version, per target the file name and SHA-256) and release.json.minisig, and
//       SHA256SUMS.minisig when SHA256SUMS is there, beside the executables of `scripts/package.mjs`.
//
//   node scripts/release-sign.mjs publish --dir dist-pkg --version 1.4.0 [--channel stable|beta] [--dry-run]
//       Uploads the executables, SHA256SUMS, release.json and the signatures as the GitHub release v<version>
//       (a pre-release for beta) with the `gh` command. With --dry-run it prints what it would run.
import { readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const here = new URL('.', import.meta.url);
const lib = async (name) => import(new URL(`../dist/update/${name}`, here));

const [cmd, ...rest] = process.argv.slice(2);
const { values } = parseArgs({
  args: rest,
  options: {
    dir: { type: 'string', default: 'dist-pkg' },
    version: { type: 'string' },
    channel: { type: 'string' },
    'public-out': { type: 'string', default: 'release-key.pub' },
    'dry-run': { type: 'boolean', default: false },
    repo: { type: 'string', default: 'kramahq/krama' },
  },
});

async function main() {
  const mini = await lib('minisign.js');
  if (cmd === 'keygen') {
    const { secret, publicKey } = mini.generateKeyPair();
    writeFileSync(values['public-out'], mini.formatPublicKey(publicKey));
    console.log(
      `Public key written to ${values['public-out']}:\n${mini.formatPublicKey(publicKey)}`,
    );
    console.log(
      'Secret key (shown once; store it as KRAMA_RELEASE_SIGNING_KEY in the pipeline secret store):',
    );
    console.log(mini.formatSecretKey(secret));
    return;
  }
  const version = values.version;
  if (!version) throw new Error('--version is required');
  const channel = values.channel ?? (version.includes('-') ? 'beta' : 'stable');
  if (channel !== 'stable' && channel !== 'beta') throw new Error('--channel is stable or beta');
  const dir = resolve(values.dir);
  if (cmd === 'sign') {
    const key = process.env.KRAMA_RELEASE_SIGNING_KEY;
    if (!key)
      throw new Error(
        'KRAMA_RELEASE_SIGNING_KEY is not set (it belongs in the pipeline secret store)',
      );
    const { signRelease } = await lib('release-tools.js');
    const out = await signRelease({ dir, version, channel, key });
    console.log(
      `Signed ${out.manifestFile}${out.sumsSignatureFile ? ' and SHA256SUMS' : ''} for ${version} (${channel}).`,
    );
    return;
  }
  if (cmd === 'publish') {
    const names = readdirSync(dir).filter(
      (n) =>
        /^krama-[a-z0-9]+-[a-z0-9]+(\.exe)?$/.test(n) ||
        ['SHA256SUMS', 'SHA256SUMS.minisig', 'release.json', 'release.json.minisig'].includes(n),
    );
    for (const need of ['release.json', 'release.json.minisig'])
      if (!names.includes(need)) throw new Error(`${need} is missing: run "sign" first`);
    const tag = `v${version}`;
    const files = names.map((n) => join(dir, n));
    const create = [
      'release',
      'create',
      tag,
      ...files,
      '--repo',
      values.repo,
      '--title',
      `Krama runner ${version}`,
      '--notes',
      `Krama runner ${version} (${channel} channel).`,
      ...(channel === 'beta' ? ['--prerelease'] : []),
    ];
    if (values['dry-run']) return console.log(`gh ${create.join(' ')}`);
    execFileSync('gh', create, { stdio: 'inherit' });
    return;
  }
  throw new Error('Usage: release-sign.mjs keygen | sign | publish (see the top of this file)');
}

main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});

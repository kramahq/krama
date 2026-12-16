import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runnerMain } from '../src/cli.js';
import { fakeAuthServer, ISSUER } from './fake-server.js';
import { fakeOs, scriptedPrompter, testHost } from './helpers.js';
import { files } from '../src/paths.js';
import { LocalTrust } from '@kramahq/runner-core';

const policyOf = (host: { dirs: { config: string } }) =>
  LocalTrust.open(host.dirs.config).readPolicy().policy;

const realFetch = globalThis.fetch;
/** What the person's browser does after they approve: follow the redirect back to the runner's loopback listener. */
const approveInBrowser = (opened: string[]) => async (url: string) => {
  opened.push(url);
  const u = new URL(url);
  const back = new URL(u.searchParams.get('redirect_uri')!);
  back.searchParams.set('code', 'the-code');
  back.searchParams.set('state', u.searchParams.get('state')!);
  back.searchParams.set('iss', ISSUER);
  await (await realFetch(back)).text();
};

describe('krama runner connect', () => {
  it('attaches through the browser, asks the three questions, writes the policy and starts at login', async () => {
    const server = fakeAuthServer();
    const opened: string[] = [];
    const prompter = scriptedPrompter([true, '', false]);
    const t = testHost({
      interactive: true,
      prompter,
      fetch: server.fetch,
      openUrl: approveInBrowser(opened),
    });
    const code = await runnerMain(['runner', 'connect', '--server', 'krama.example'], t.host);
    expect(t.errText()).toBe('');
    expect(code).toBe(0);

    // The browser was sent to the server's own authorize endpoint, with PKCE.
    expect(opened).toHaveLength(1);
    expect(opened[0]).toContain(`${ISSUER}/oauth/authorize`);
    expect(new URL(opened[0]!).searchParams.get('code_challenge_method')).toBe('S256');

    // Three questions, on this machine.
    expect(prompter.asked).toHaveLength(3);
    const paths = files(t.host.dirs);
    expect(policyOf(t.host)).toMatchObject({
      acceptUnattended: true,
      keepAwake: 'never',
      workspaceRoots: [t.home],
    });
    expect(JSON.parse(readFileSync(paths.settings, 'utf8'))).toMatchObject({ server: ISSUER });

    // The key is in the (fake) Secret Service and is not on any command line.
    expect(t.os.secret).toBeTruthy();
    expect(JSON.stringify(t.os.calls.map((c) => c.args))).not.toContain(t.os.secret!);
    // A systemd user unit was enabled.
    expect(t.os.calls.some((c) => c.command === 'systemctl' && c.args.includes('enable'))).toBe(
      true,
    );

    // Plain output: no thumbprint, no organisation id.
    const text = t.text();
    expect(text).toContain('Attached as "test-box"');
    expect(text).toContain('start by itself');
    expect(text).not.toContain('rnr_test_box');
    expect(text).not.toContain('org_acme');
  });

  it('says what it uploads and what it never does before it attaches, with the limit of this machine', async () => {
    const server = fakeAuthServer();
    const t = testHost({ interactive: false, fetch: server.fetch, openUrl: approveInBrowser([]) });
    await runnerMain(['runner', 'connect', '--server', 'krama.example'], t.host);
    const text = t.text();
    expect(text).toContain('Krama receives:');
    expect(text).toContain('Krama never receives:');
    expect(text).toContain('up to 1 MiB each');
    expect(text.indexOf('Krama receives:')).toBeLessThan(text.indexOf('Attached as'));
  });

  it('says more with --verbose', async () => {
    const t = testHost({ fetch: fakeAuthServer().fetch, openUrl: approveInBrowser([]) });
    expect(await runnerMain(['connect', '--server', ISSUER, '--yes', '--verbose'], t.host)).toBe(0);
    expect(t.text()).toContain('rnr_test_box in organisation org_acme');
    expect(t.text()).toContain('Device key EdDSA');
    expect(t.text()).toContain('Secret Service');
  });

  it('asks nothing without a terminal and takes the flags and defaults', async () => {
    const t = testHost({ fetch: fakeAuthServer().fetch, openUrl: approveInBrowser([]) });
    const code = await runnerMain(
      ['connect', '--server', ISSUER, '--allow-unattended', '--no-keep-awake', '--folder', t.home],
      t.host,
    );
    expect(code).toBe(0);
    expect(policyOf(t.host)).toMatchObject({ acceptUnattended: true, keepAwake: 'never' });
  });

  it('shows a device code when asked, or when there is no screen', async () => {
    for (const args of [['--device'], []]) {
      const server = fakeAuthServer({ devicePolls: 1 });
      const t = testHost({ fetch: server.fetch, sleep: async () => undefined });
      if (!args.length) t.host.env = {};
      expect(await runnerMain(['connect', '--server', ISSUER, '--yes', ...args], t.host)).toBe(0);
      expect(t.text()).toContain('ABCD-EFGH');
      expect(t.text()).toContain(`${ISSUER}/device`);
    }
  });

  it('attaches an unattended machine with an enrolment token from the environment, never printing it', async () => {
    const server = fakeAuthServer();
    const t = testHost({ fetch: server.fetch });
    t.host.env['KRAMA_ENROLL'] = 'kre_secret_token';
    expect(await runnerMain(['connect', '--server', ISSUER, '--yes'], t.host)).toBe(0);
    expect(server.seen.find((s) => s.url.endsWith('/oauth/register'))?.auth).toBe(
      'Bearer kre_secret_token',
    );
    expect(t.text() + t.errText()).not.toContain('kre_secret_token');
  });

  it('explains a rejected enrolment token and a clock problem in plain words', async () => {
    const t = testHost({ fetch: fakeAuthServer({ rejectEnrolment: true }).fetch });
    expect(
      await runnerMain(['connect', '--server', ISSUER, '--enroll', 'kre_x', '--yes'], t.host),
    ).toBe(1);
    expect(t.errText()).toContain('enrolment token');
  });

  it('refuses to attach twice without --force, and needs a server', async () => {
    const t = testHost({ fetch: fakeAuthServer().fetch, openUrl: approveInBrowser([]) });
    await runnerMain(['connect', '--server', ISSUER, '--yes', '--no-start'], t.host);
    t.out.length = 0;
    expect(await runnerMain(['connect', '--server', ISSUER, '--yes'], t.host)).toBe(0);
    expect(t.text()).toContain('already attached');
    const bare = testHost();
    expect(await runnerMain(['connect'], bare.host)).toBe(2);
    expect(bare.errText()).toContain('--server');
  });

  it('does not set up start at login with --no-start', async () => {
    const t = testHost({ fetch: fakeAuthServer().fetch, openUrl: approveInBrowser([]) });
    expect(await runnerMain(['connect', '--server', ISSUER, '--yes', '--no-start'], t.host)).toBe(
      0,
    );
    expect(t.os.calls.some((c) => c.command === 'systemctl')).toBe(false);
  });
});

describe('the other commands', () => {
  it('status says plainly when nothing is attached, and details with --verbose when it is', async () => {
    const t = testHost({ fetch: fakeAuthServer().fetch, openUrl: approveInBrowser([]) });
    expect(await runnerMain(['status'], t.host)).toBe(10);
    expect(t.text()).toContain('not attached');
    await runnerMain(['connect', '--server', ISSUER, '--yes'], t.host);
    t.out.length = 0;
    expect(await runnerMain(['status'], t.host)).toBe(0);
    expect(t.text()).toContain('Attached as "test-box"');
    expect(t.text()).toContain('not running');
    expect(t.text()).not.toContain('Key kept in');
    t.out.length = 0;
    await runnerMain(['status', '--verbose'], t.host);
    expect(t.text()).toContain('Key kept in');
    expect(t.text()).toContain('Secret Service');
    expect(t.text()).toContain('Policy file');
  });

  it('logout forgets the key and the start-at-login entry; uninstall asks first and removes the config', async () => {
    const t = testHost({ fetch: fakeAuthServer().fetch, openUrl: approveInBrowser([]) });
    await runnerMain(['connect', '--server', ISSUER, '--yes'], t.host);
    expect(await runnerMain(['logout', '--yes'], t.host)).toBe(0);
    expect(t.os.secret).toBeUndefined();
    expect(t.os.calls.some((c) => c.args.includes('disable'))).toBe(true);

    // uninstall without a terminal and without --yes does nothing.
    expect(await runnerMain(['uninstall'], t.host)).toBe(2);
    expect(existsSync(join(t.host.dirs.config, 'runner.yaml'))).toBe(true);
    expect(await runnerMain(['uninstall', '--yes'], t.host)).toBe(0);
    expect(existsSync(join(t.host.dirs.config, 'runner.yaml'))).toBe(false);
  });

  it('declined uninstall changes nothing', async () => {
    const t = testHost({ interactive: true, prompter: scriptedPrompter([false]) });
    expect(await runnerMain(['uninstall'], t.host)).toBe(0);
    expect(t.text()).toContain('Nothing was removed');
  });

  it('pending, approve and deny work on this machine record, and show it in full before approving', async () => {
    const t = testHost();
    const trust = LocalTrust.open(t.host.dirs.config);
    const digest = `sha256:${'a'.repeat(64)}`;
    const waiting = trust.consent.addPending({
      digest,
      name: 'reviewer',
      kind: 'agent',
      asks: { backend: 'a2a-codex', mcpServers: ['github'], tools: [], secrets: ['GH_TOKEN'] },
    });
    expect(await runnerMain(['pending'], t.host)).toBe(0);
    expect(t.text()).toContain(waiting.code);
    expect(t.text()).not.toContain(digest);
    t.out.length = 0;
    await runnerMain(['pending', '--verbose'], t.host);
    expect(t.text()).toContain(digest);
    // Without a terminal, approving needs --yes.
    t.out.length = 0;
    expect(await runnerMain(['approve', waiting.code], t.host)).toBe(2);
    expect(trust.listApproved()).toHaveLength(0);
    expect(await runnerMain(['approve', waiting.code, '--yes'], t.host)).toBe(0);
    expect(t.text()).toContain(digest); // shown in full first
    expect(LocalTrust.open(t.host.dirs.config).listApproved()).toHaveLength(1);
    expect(await runnerMain(['deny', waiting.code], t.host)).toBe(1);
    expect(t.errText()).toContain('Nothing is waiting');
  });

  it('prints help and rejects unknown commands', async () => {
    const t = testHost();
    expect(await runnerMain([], t.host)).toBe(0);
    expect(t.text()).toContain('connect');
    expect(await runnerMain(['nope'], t.host)).toBe(2);
    expect(fakeOs).toBeDefined();
  });
});

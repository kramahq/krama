#!/usr/bin/env node
import { describeObjectStore } from '@kramahq/object-store';
import { ConfigError } from './api/config.js';
import { PolicyError, integrationLines } from './api/policy.js';
import { accessLines } from './api/ui.js';
import { IdentityKeyError } from './identity/storage.js';
import { ExternalAgentsError, externalAgentLines } from './agents/external-settings.js';
import { serve } from './serve.js';

try {
  const s = await serve({ argv: process.argv.slice(2) });
  console.log(`Krama API listening on ${s.url}/api/v1 (home ${s.config.home})`);
  // Only the host is shown: the connection string holds a password.
  if (s.config.databaseUrl)
    console.log(`Database: Postgres at ${new URL(s.config.databaseUrl).host}`);
  const packs = await s.krama.packs.list();
  console.log(
    packs.length
      ? `Packs: ${packs.map((p) => p.id).join(', ')}`
      : 'Packs: none (install one, or start with --pack <dir>)',
  );
  for (const l of accessLines({
    url: s.url,
    host: s.config.host,
    home: s.config.home,
    token: s.config.token,
    tokenGiven: s.config.tokenGiven === true,
    uiServed: s.uiServed,
    uiOff: s.config.uiDir === undefined,
    isTTY: process.stdout.isTTY === true,
    printLink: s.config.printLink,
  }))
    console.log(l);
  if (s.config.devRunnerConnect)
    console.log(
      'Runner connections: ON, development only (an admin token connects a runner at /api/v1/runners/connect)',
    );
  console.log(`Recovery after a restart: ${s.config.recovery}`);
  if (s.config.objectStore) console.log(`Files: ${describeObjectStore(s.config.objectStore)}`);
  if (s.krama.replicas)
    console.log(`Replica: ${s.krama.replicas.id} (several servers share this database)`);
  console.log(`Policy: ${s.config.policySources.join(' < ')}`);
  const official = s.config.policy.officialSource;
  console.log(
    official
      ? `Official source: ${official.url}@${official.sha.slice(0, 12)}`
      : 'Official source: off (no official packs are listed)',
  );
  const key = s.krama.identityKey;
  if (key.state === 'rotated') {
    const n = Object.values(key.resealed).reduce((a, b) => a + b, 0);
    console.log(
      `Identity key: rotated from ${key.from} to ${key.keyId} (${n} value(s) sealed again)`,
    );
  } else if (s.config.identityKeyPrevious?.length)
    console.log(
      `Identity key: ${key.keyId}; KRAMA_IDENTITY_KEY_PREVIOUS can be removed once every replica runs this key`,
    );
  for (const l of integrationLines(s.config.policy.integrations)) console.log(l);
  for (const l of externalAgentLines(s.config.policy.externalAgents, s.config.policy.externalHosts))
    console.log(l);
  if (s.config.tokenGenerated)
    console.log(`A new access token was written to ${s.config.home}/token`);
  const stop = () => void s.close().finally(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
} catch (e) {
  if (
    e instanceof ConfigError ||
    e instanceof PolicyError ||
    e instanceof IdentityKeyError ||
    e instanceof ExternalAgentsError
  ) {
    console.error(e.message);
    process.exit(2);
  }
  throw e;
}

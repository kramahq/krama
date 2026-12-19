/**
 * What a request costs the database in round trips (issue #91), counted the way a Postgres server sees them: each
 * statement, and each transaction's `begin` and `commit`. These numbers are pinned so that a change that adds round
 * trips to the hot paths is noticed; see docs/database-round-trips.md.
 */
import type { OrgId } from '@kramahq/contract';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SecretBox, pgIdentity, type OpenedStore, type PgIdentity } from '../src/index.js';
import { openCounted } from './fast-pglite.js';

const ORG_A = 'org_rtA' satisfies OrgId;
const ORG_B = 'org_rtB' satisfies OrgId;
const NOW = 1_800_000_000_000;

let db: Awaited<ReturnType<typeof openCounted>>;
let store: OpenedStore;
let id: PgIdentity;

beforeAll(async () => {
  db = await openCounted();
  store = db.store;
  id = pgIdentity(store.db, store.rls, { box: new SecretBox(SecretBox.generateKey()) });
  for (const org of [ORG_A, ORG_B])
    await store.store.organizations.add({
      id: org,
      name: org,
      createdAt: new Date(NOW).toISOString(),
    });
  for (const [uid, name] of [
    ['u_rt1', 'Ada'],
    ['u_rt2', 'Grace'],
  ] as const)
    await id.directory.putUser({
      id: uid,
      issuer: 'https://idp.example',
      subject: uid,
      name,
      email: `${uid}@example.com`,
      createdAt: new Date(NOW).toISOString(),
    });
  await id.directory.setMembership('u_rt1', ORG_A, ['admin']);
  await id.directory.setMembership('u_rt1', ORG_B, ['viewer']);
  await id.directory.setMembership('u_rt2', ORG_A, ['operator']);
});
afterAll(() => store.close());

const session = (key: string, userId: string) => ({
  key,
  userId,
  orgId: ORG_A,
  connectionId: 'idp_rt' as never,
  createdAt: NOW,
  expiresAt: NOW + 3_600_000,
  lastSeenAt: NOW,
  idleMs: 600_000,
});

describe('round trips', () => {
  beforeEach(() => db.reset());

  it('an organisation-scoped repository call is one transaction: begin, scope, query, commit', async () => {
    await store.store.forOrg(ORG_A).runs.get('run_none' as never);
    expect(db.statements().map((s) => s.trim().split(/\s+/)[0]!.toLowerCase())).toEqual([
      'begin',
      'select', // set_config of the organisation (and the plain role)
      'select',
      'commit',
    ]);
  });

  it('a session-cookie request reads session, person and memberships in one transaction', async () => {
    await id.sessions.create(session('k_rt1', 'u_rt1'));
    await id.sessions.create(session('k_rt2', 'u_rt2'));

    // What it cost before: three transactions.
    db.reset();
    const s = await id.sessions.use('k_rt1', NOW + 1);
    const user = await id.directory.getUser(s!.userId);
    const memberships = await id.directory.memberships(s!.userId);
    const before = db.count();
    expect(before).toBe(12);

    db.reset();
    const r = await id.sessions.useWithPerson('k_rt1', NOW + 2);
    expect(db.count()).toBe(5); // begin, scope, session (naming its person), person with memberships, commit
    expect(r?.session.userId).toBe('u_rt1');
    expect(r?.user).toEqual(user);
    expect(r?.memberships).toEqual(memberships);
    expect(r?.memberships).toEqual([
      { orgId: ORG_A, roles: ['admin'] },
      { orgId: ORG_B, roles: ['viewer'] },
    ]);

    // A use that moves `lastSeenAt` writes it in the same transaction: one more statement.
    db.reset();
    expect(await id.sessions.useWithPerson('k_rt1', NOW + 60_000)).toBeDefined();
    expect(db.count()).toBe(6);
  });

  it('shows the session’s own person and nothing more, and nothing for an ended or unknown session', async () => {
    await id.sessions.create(session('k_rt3', 'u_rt2'));
    const r = await id.sessions.useWithPerson('k_rt3', NOW + 5);
    expect(r?.user?.name).toBe('Grace');
    expect(r?.memberships).toEqual([{ orgId: ORG_A, roles: ['operator'] }]);
    expect(await id.sessions.useWithPerson('k_unknown', NOW)).toBeUndefined();
    // Past its end: removed, not returned.
    expect(await id.sessions.useWithPerson('k_rt3', NOW + 3_600_001)).toBeUndefined();
    expect(await id.sessions.use('k_rt3', NOW + 6)).toBeUndefined();
  });

  it('answers a session whose person is gone without a person', async () => {
    await id.sessions.create(session('k_rt4', 'u_gone'));
    const r = await id.sessions.useWithPerson('k_rt4', NOW + 7);
    expect(r?.session.userId).toBe('u_gone');
    expect(r?.user).toBeUndefined();
    expect(r?.memberships).toEqual([]);
  });
});

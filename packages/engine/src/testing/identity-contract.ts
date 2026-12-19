import type { OrgId } from '@kramahq/contract';
import type {
  IdentityDirectory,
  SessionStorage,
  SignInAttemptStorage,
  StoredConnection,
  StoredSession,
  StoredSignInAttempt,
} from '../ports/identity.js';
import type { Harness } from './contracts.js';

const ORG_A = 'org_identityA' satisfies OrgId;
const ORG_B = 'org_identityB' satisfies OrgId;
const at = '2026-12-16T09:00:00.000Z';

/** A connection for the identity suites. The credential is a placeholder, not a secret of any real provider. */
export const sampleConnection = (
  id: string,
  orgId: OrgId,
  over: Partial<StoredConnection> = {},
): StoredConnection => ({
  id: id as StoredConnection['id'],
  orgId,
  name: `Provider ${id}`,
  issuer: 'https://idp.example.test',
  clientId: `client-${id}`,
  clientAuth: 'client_secret_basic',
  clientSecret: 'placeholder',
  scopes: ['openid', 'email'],
  allowedDomains: ['example.test'],
  enabled: true,
  source: 'api',
  createdAt: at,
  updatedAt: at,
  ...over,
});

/** What every `IdentityDirectory` adapter must guarantee (ADR-0036, ADR-0038). */
export function identityDirectoryContract(
  h: Harness,
  make: () => IdentityDirectory | Promise<IdentityDirectory>,
): void {
  const { describe, it, expect } = h;
  describe('IdentityDirectory contract', () => {
    it('refuses anything that is not an organisation id', async () => {
      const d = await make();
      for (const bad of ['', 'run_1', 'org_', 'org_../x'])
        expect(() => d.connections(bad as OrgId)).toThrow();
    });

    it('keeps connections per organisation: list, get, change and delete', async () => {
      const d = await make();
      const a = d.connections(ORG_A);
      const b = d.connections(ORG_B);
      await a.put(sampleConnection('idp_a1', ORG_A));
      expect((await a.list()).map((c) => c.id)).toEqual(['idp_a1']);
      expect(await b.list()).toHaveLength(0);
      expect(await b.get('idp_a1')).toBeUndefined();
      expect(await b.delete('idp_a1')).toBe(false);
      await expect(b.put(sampleConnection('idp_a1', ORG_B))).rejects.toThrow();
      await expect(b.put(sampleConnection('idp_a2', ORG_A))).rejects.toThrow();
      expect((await a.get('idp_a1'))?.orgId).toBe(ORG_A);
      await a.put(
        sampleConnection('idp_a1', ORG_A, {
          name: 'Renamed',
          trustUnverifiedEmail: true,
          defaultRole: 'viewer',
          roleMapping: { claim: 'groups', values: { ops: 'operator' } },
        }),
      );
      expect(await a.get('idp_a1')).toMatchObject({
        name: 'Renamed',
        trustUnverifiedEmail: true,
        defaultRole: 'viewer',
        roleMapping: { claim: 'groups', values: { ops: 'operator' } },
        clientSecret: 'placeholder',
      });
      expect(await a.delete('idp_a1')).toBe(true);
      expect(await a.get('idp_a1')).toBeUndefined();
    });

    it('finds enabled connections by email domain across organisations', async () => {
      const d = await make();
      expect(await d.hasConnections()).toBe(false);
      await d.connections(ORG_A).put(sampleConnection('idp_d1', ORG_A));
      await d
        .connections(ORG_B)
        .put(sampleConnection('idp_d2', ORG_B, { allowedDomains: ['other.test', 'example.test'] }));
      await d
        .connections(ORG_B)
        .put(sampleConnection('idp_d3', ORG_B, { allowedDomains: ['off.test'], enabled: false }));
      expect(await d.hasConnections()).toBe(true);
      expect((await d.connectionsForDomain('example.test')).map((c) => c.id)).toEqual([
        'idp_d1',
        'idp_d2',
      ]);
      expect((await d.connectionsForDomain('other.test')).map((c) => c.id)).toEqual(['idp_d2']);
      expect(await d.connectionsForDomain('off.test')).toHaveLength(0);
      expect(await d.connectionsForDomain('sub.example.test')).toHaveLength(0);
    });

    it('keeps one user per issuer and subject', async () => {
      const d = await make();
      const user = {
        id: 'usr_1',
        issuer: 'https://idp.example.test',
        subject: 's1',
        name: 'Ana',
        email: 'ana@example.test',
        createdAt: at,
      };
      await d.putUser(user);
      expect(await d.getUser('usr_1')).toMatchObject(user);
      expect((await d.findUser(user.issuer, 's1'))?.id).toBe('usr_1');
      expect(await d.findUser('https://other.example.test', 's1')).toBeUndefined();
      await d.putUser({ ...user, name: 'Ana B' });
      expect((await d.getUser('usr_1'))?.name).toBe('Ana B');
      await expect(d.putUser({ ...user, id: 'usr_2' })).rejects.toThrow();
    });

    it('sets, changes and removes memberships per organisation', async () => {
      const d = await make();
      expect(await d.memberships('usr_m')).toHaveLength(0);
      await d.setMembership('usr_m', ORG_A, ['viewer']);
      await d.setMembership('usr_m', ORG_B, ['admin']);
      await d.setMembership('usr_m', ORG_A, ['approver']);
      expect(await d.memberships('usr_m')).toEqual([
        { orgId: ORG_A, roles: ['approver'] },
        { orgId: ORG_B, roles: ['admin'] },
      ]);
      await d.setMembership('usr_m', ORG_A, []);
      expect(await d.memberships('usr_m')).toEqual([{ orgId: ORG_B, roles: ['admin'] }]);
      expect(await d.memberships('usr_other')).toHaveLength(0);
      await expect(d.setMembership('usr_m', 'nope' as OrgId, ['viewer'])).rejects.toThrow();
    });

    it('lists the people of one organisation with their roles, oldest first', async () => {
      const d = await make();
      const person = (id: string) => ({
        id,
        issuer: 'https://idp.example.test',
        subject: `sub-${id}`,
        name: `Name ${id}`,
        createdAt: at,
      });
      for (const id of ['usr_l1', 'usr_l2', 'usr_l3']) await d.putUser(person(id));
      await d.setMembership('usr_l1', ORG_A, ['admin']);
      await d.setMembership('usr_l2', ORG_B, ['viewer']);
      await d.setMembership('usr_l3', ORG_A, ['viewer']);
      await d.setMembership('usr_ghost', ORG_A, ['viewer']); // no record of the person: left out
      const mine = await d.members(ORG_A);
      expect(mine.map((m) => [m.user.id, m.roles])).toEqual([
        ['usr_l1', ['admin']],
        ['usr_l3', ['viewer']],
      ]);
      expect((await d.members(ORG_B)).map((m) => m.user.id)).toEqual(['usr_l2']);
      await d.setMembership('usr_l1', ORG_A, []);
      expect((await d.members(ORG_A)).map((m) => m.user.id)).toEqual(['usr_l3']);
      await expect(d.members('nope' as OrgId)).rejects.toThrow();
    });
  });
}

const session = (key: string, over: Partial<StoredSession> = {}): StoredSession => ({
  key,
  userId: 'usr_s1',
  connectionId: 'idp_s1' as StoredSession['connectionId'],
  orgId: ORG_A,
  createdAt: 0,
  expiresAt: 1000,
  lastSeenAt: 0,
  idleMs: 300,
  ...over,
});

/** What every `SessionStorage` adapter must guarantee. */
export function sessionStorageContract(
  h: Harness,
  make: () => SessionStorage | Promise<SessionStorage>,
): void {
  const { describe, it, expect } = h;
  describe('SessionStorage contract', () => {
    it('keeps a session until its longest life or idle time ends it', async () => {
      const s = await make();
      await s.create(session('k1', { idToken: 'header.payload.signature' }));
      expect(await s.use('k1', 200)).toMatchObject({
        key: 'k1',
        userId: 'usr_s1',
        orgId: ORG_A,
        connectionId: 'idp_s1',
        idToken: 'header.payload.signature',
        expiresAt: 1000,
      });
      expect(await s.use('k1', 450)).toBeDefined();
      expect(await s.use('k1', 800)).toBeUndefined(); // idle since 450
      expect(await s.use('k1', 300)).toBeUndefined(); // and gone, whatever the clock says now
      await s.create(session('k2', { createdAt: 800, lastSeenAt: 800, expiresAt: 1800 }));
      for (let t = 900; t < 1800; t += 200) expect(await s.use('k2', t)).toBeDefined();
      expect(await s.use('k2', 1800)).toBeUndefined();
      expect(await s.use('nonsense', 0)).toBeUndefined();
    });

    it('ends one session, every session of a person, and those that have ended', async () => {
      const s = await make();
      await s.create(session('a1', { userId: 'usr_a' }));
      await s.create(session('a2', { userId: 'usr_a', orgId: ORG_B }));
      await s.create(session('b1', { userId: 'usr_b' }));
      await s.create(session('old', { userId: 'usr_b', expiresAt: 100 }));
      await s.delete('b1');
      expect(await s.use('b1', 10)).toBeUndefined();
      await s.deleteForUser('usr_a');
      expect(await s.use('a1', 10)).toBeUndefined();
      expect(await s.use('a2', 10)).toBeUndefined();
      await s.create(session('live', { userId: 'usr_b', expiresAt: 10_000, idleMs: 10_000 }));
      expect(await s.sweep(500)).toBe(1);
      expect(await s.use('live', 600)).toBeDefined();
    });
  });
}

const attempt = (over: Partial<StoredSignInAttempt> = {}): StoredSignInAttempt => ({
  connectionId: 'idp_s1' as StoredSignInAttempt['connectionId'],
  orgId: ORG_A,
  state: 'state-1',
  nonce: 'nonce-1',
  codeVerifier: 'verifier-1',
  returnTo: '/runs',
  expiresAt: 600,
  ...over,
});

/** What every `SignInAttemptStorage` adapter must guarantee. */
export function signInAttemptStorageContract(
  h: Harness,
  make: () => SignInAttemptStorage | Promise<SignInAttemptStorage>,
): void {
  const { describe, it, expect } = h;
  describe('SignInAttemptStorage contract', () => {
    it('hands an attempt out once, before it expires, and keeps only so many open', async () => {
      const s = await make();
      expect(await s.put('t1', attempt(), 0, 2)).toBe(true);
      expect(await s.put('t2', attempt({ state: 'state-2' }), 0, 2)).toBe(true);
      expect(await s.put('t3', attempt(), 0, 2)).toBe(false);
      expect(await s.take('t1', 10)).toEqual(attempt());
      expect(await s.take('t1', 10)).toBeUndefined();
      expect(await s.put('t3', attempt({ expiresAt: 50 }), 10, 2)).toBe(true);
      expect(await s.take('t2', 600)).toBeUndefined(); // expired
      // Expired attempts do not count against the limit, and a sweep removes them.
      expect(await s.put('t4', attempt({ expiresAt: 5000 }), 100, 2)).toBe(true);
      expect(await s.sweep(100)).toBe(1);
      expect(await s.take('t4', 200)).toMatchObject({ state: 'state-1', expiresAt: 5000 });
      expect(await s.take('none', 0)).toBeUndefined();
    });
  });
}

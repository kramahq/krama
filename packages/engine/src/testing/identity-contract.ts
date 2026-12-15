import type { OrgId } from '@kramahq/contract';
import type { IdentityDirectory, StoredConnection } from '../ports/identity.js';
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
      await a.put(sampleConnection('idp_a1', ORG_A, { name: 'Renamed' }));
      expect((await a.get('idp_a1'))?.name).toBe('Renamed');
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
  });
}

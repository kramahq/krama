/**
 * A runner authorization server in the test, over in-memory storage and `inject` (no database, no port for the server),
 * with a small browser that follows redirects and a cookie jar, and `fetch` for the runner library that reaches it. The
 * one real socket is the library's own loopback listener, which is what a redirect to `127.0.0.1` reaches.
 */
import {
  MemoryKeyStore,
  RunnerCredentials,
  attachWithBrowser,
  type RunnerIdentity,
} from '@kramahq/runner-identity';
import type { OrgId } from '@kramahq/contract';
import { UlidIdGenerator } from '@kramahq/engine';
import { MemoryOAuthStorage, MemoryRunnerStore, MemorySigningKeys } from '@kramahq/engine/testing';
import Fastify, { type FastifyInstance } from 'fastify';
import { MemoryIdentityDirectory } from '../src/identity/directory.js';
import { IdentityService } from '../src/identity/service.js';
import { RunnerAuth, type RunnerAudit } from '../src/runner-auth/index.js';

export const ISSUER = 'https://krama.test';
export const ORG_ACME = 'org_acme' satisfies OrgId;
export const ORG_OTHER = 'org_other' satisfies OrgId;
export const CONNECTION = 'idp_main';

export interface Person {
  id: string;
  name: string;
  roles: Record<string, string[]>;
}

export const PEOPLE: Record<string, Person> = {
  ana: { id: 'usr_ana', name: 'Ana', roles: { [ORG_ACME]: ['operator'] } },
  ben: { id: 'usr_ben', name: 'Ben', roles: { [ORG_ACME]: ['viewer'] } },
  carol: { id: 'usr_carol', name: 'Carol', roles: { [ORG_ACME]: ['admin'] } },
  dave: { id: 'usr_dave', name: 'Dave', roles: { [ORG_OTHER]: ['operator'] } },
};

export interface Recorded {
  orgId: string;
  kind: string;
  actor: { id: string; type: string };
  subject: { type: string; id: string };
  detail: Record<string, unknown>;
}

export interface Env {
  app: FastifyInstance;
  auth: RunnerAuth;
  identity: IdentityService;
  runners: MemoryRunnerStore;
  oauth: MemoryOAuthStorage;
  audit: Recorded[];
  revoked: string[];
  connected: Set<string>;
  /** The server's clock is the real one plus `skew` (ms): move it to test what happens when time passes. */
  clock: { skew: number };
  /** `fetch` for the runner library: goes to the server through `inject`. */
  fetch: typeof fetch;
  browser(): Browser;
  signIn(person: string): Promise<string>;
  close(): Promise<void>;
}

export async function startEnv(
  o: { signing?: { rotateAfterMs?: number; retireAfterMs?: number } } = {},
): Promise<Env> {
  const clock = { skew: 0 };
  const now = () => Date.now() + clock.skew;
  const runners = new MemoryRunnerStore();
  const oauth = new MemoryOAuthStorage();
  const directory = new MemoryIdentityDirectory();
  const ids = new UlidIdGenerator();
  for (const p of Object.values(PEOPLE)) {
    await directory.putUser({
      id: p.id,
      issuer: 'https://idp.test',
      subject: p.id,
      name: p.name,
      email: `${p.name.toLowerCase()}@example.com`,
      createdAt: new Date(now()).toISOString(),
    });
    for (const [org, roles] of Object.entries(p.roles))
      await directory.setMembership(p.id, org as OrgId, roles as never);
  }
  const identity = new IdentityService({ directory, publicUrl: ISSUER, ids, now });
  const audit: Recorded[] = [];
  const revoked: string[] = [];
  const connected = new Set<string>();
  const record: RunnerAudit = async (orgId, kind, actor, subject, detail) => {
    audit.push({ orgId, kind, actor, subject, detail });
  };
  const app = Fastify({ routerOptions: { ignoreTrailingSlash: true } });
  const auth = await RunnerAuth.create({
    publicUrl: ISSUER,
    runners,
    oauth,
    signingKeys: new MemorySigningKeys(),
    identity,
    ids,
    audit: record,
    orgName: async (id) => (id === ORG_ACME ? 'Acme' : 'Other Org'),
    cookieKey: Buffer.alloc(32, 7),
    hub: {
      connected: (id) => connected.has(id),
      revoke: (id) => void revoked.push(id),
    },
    now,
    ...(o.signing ? { signing: o.signing } : {}),
  });
  auth.register(app);
  await app.ready();

  const fetchVia: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ]),
    );
    const res = await app.inject({
      method: (init?.method ?? 'GET') as 'GET',
      url: url.pathname + url.search,
      headers: { host: url.host, ...headers },
      ...(init?.body !== undefined ? { payload: init.body as string } : {}),
    });
    const h = new Headers();
    for (const [k, v] of Object.entries(res.headers))
      if (Array.isArray(v)) for (const x of v) h.append(k, x);
      else if (v !== undefined) h.set(k, String(v));
    return new Response([204, 304].includes(res.statusCode) ? null : res.rawPayload, {
      status: res.statusCode,
      headers: h,
    });
  };

  const env: Env = {
    app,
    auth,
    identity,
    runners,
    oauth,
    audit,
    revoked,
    connected,
    clock,
    fetch: fetchVia,
    browser: () => new Browser(env),
    signIn: async (person) => {
      const p = PEOPLE[person]!;
      const org = Object.keys(p.roles)[0] as OrgId;
      const { cookie } = await identity.sessions.create({
        userId: p.id,
        connectionId: CONNECTION,
        orgId: org,
      } as never);
      return cookie;
    },
    close: async () => {
      auth.close();
      await app.close();
    },
  };
  return env;
}

interface Cookie {
  value: string;
  path: string;
}

/** A browser: a cookie jar, redirects followed by hand, and the loopback address reached over a real socket. */
export class Browser {
  readonly jar = new Map<string, Cookie>();
  /** Every address visited, in order (for assertions about the redirect chain). */
  readonly visited: string[] = [];
  constructor(
    private readonly env: Env,
    /** The address of the server the browser is on. */
    private readonly origin: string = ISSUER,
  ) {
    this.at = origin;
  }

  private cookieHeader(path: string): string {
    return [...this.jar]
      .filter(([, c]) => path.startsWith(c.path))
      .map(([n, c]) => `${n}=${c.value}`)
      .join('; ');
  }

  private store(setCookies: string[]) {
    for (const raw of setCookies) {
      const [pair, ...attrs] = raw.split(';').map((s) => s.trim());
      const i = pair!.indexOf('=');
      const name = pair!.slice(0, i);
      const value = pair!.slice(i + 1);
      const path = attrs.find((a) => /^path=/i.test(a))?.slice(5) ?? '/';
      if (value === '' || attrs.some((a) => /^max-age=0$/i.test(a))) this.jar.delete(name);
      else this.jar.set(name, { value, path });
    }
  }

  setCookie(name: string, value: string) {
    this.jar.set(name, { value, path: '/' });
  }

  /** One request to the server, without following redirects. */
  async request(
    method: string,
    url: string,
    form?: Record<string, string>,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; location?: string; body: string; headers: Headers }> {
    const u = new URL(url, this.origin);
    this.visited.push(`${method} ${u.pathname}`);
    const res = await this.env.fetch(u.href, {
      method,
      headers: {
        cookie: this.cookieHeader(u.pathname),
        ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
        ...headers,
      },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
    });
    this.store(res.headers.getSetCookie());
    return {
      status: res.status,
      ...(res.headers.get('location') ? { location: res.headers.get('location')! } : {}),
      body: await res.text(),
      headers: res.headers,
    };
  }

  /** The last address on the server this browser was at. */
  at: string;

  /** Follows redirects on the server until a page, or a redirect to another host (returned, not followed). */
  async follow(method: string, url: string, form?: Record<string, string>) {
    let res = await this.request(method, url, form);
    this.at = new URL(url, this.origin).href;
    for (let i = 0; i < 10 && res.location && [301, 302, 303].includes(res.status); i++) {
      const next = new URL(res.location, this.origin);
      if (next.origin !== new URL(this.origin).origin) return { ...res, final: next };
      this.at = next.href;
      res = await this.request('GET', next.href);
    }
    return { ...res, final: undefined as URL | undefined };
  }

  /**
   * The person opens `url` (the address the runner sent them to), signs in if needed (their session is made directly: the
   * OpenID Connect sign-in has its own tests), and answers the page. Returns the page shown last, or the loopback address
   * the browser was sent to (the caller delivers it over a real socket).
   */
  async approve(
    url: string,
    as: string,
    decision: 'approve' | 'deny' = 'approve',
  ): Promise<{ page: string; status: number; loopback?: URL }> {
    let r = await this.follow('GET', url);
    if (r.final) return { page: '', status: r.status, loopback: r.final };
    if (/Sign in to Krama/.test(r.body)) {
      this.setCookie(this.env.identity.cookies.session, await this.env.signIn(as));
      r = await this.follow('GET', this.at);
    }
    const csrf = /name="csrf" value="([^"]+)"/.exec(r.body)?.[1];
    if (!csrf) return { page: r.body, status: r.status };
    const done = await this.follow('POST', this.at, { csrf, decision });
    return done.final
      ? { page: '', status: done.status, loopback: done.final }
      : { page: done.body, status: done.status };
  }

  /** Delivers the loopback redirect the way a browser does: a plain GET to the runner's own listener. */
  static async deliver(loopback: URL): Promise<number> {
    const res = await fetch(loopback, { redirect: 'manual' });
    await res.body?.cancel();
    return res.status;
  }
}

/** Attaches a runner the way `krama runner connect` does, with `person` approving in a simulated browser. */
export async function attach(
  env: Env,
  person = 'ana',
  o: { machineName?: string; org?: string; decision?: 'approve' | 'deny' } = {},
): Promise<{ identity: RunnerIdentity; store: MemoryKeyStore; creds: RunnerCredentials }> {
  const store = new MemoryKeyStore();
  const browser = env.browser();
  const identity = await attachWithBrowser({
    issuer: ISSUER,
    machineName: o.machineName ?? `${person}'s laptop`,
    os: 'linux',
    ...(o.org ? { org: o.org } : {}),
    keyStore: store,
    fetch: env.fetch,
    timeoutMs: 5000,
    openUrl: async (url) => {
      const r = await browser.approve(url, person, o.decision ?? 'approve');
      if (r.loopback) void Browser.deliver(r.loopback);
    },
  });
  return {
    identity,
    store,
    creds: new RunnerCredentials({ identity, keyStore: store, fetch: env.fetch }),
  };
}

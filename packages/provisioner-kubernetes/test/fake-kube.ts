import { KubeError, type KubeApi, type KubeKind, type KubeObject } from '../src/index.js';

const keyOf = (k: KubeKind, ns: string | undefined, name: string): string =>
  `${k.apiVersion}|${k.kind}|${ns ?? ''}|${name}`;

const matches = (labels: Record<string, string> | undefined, selector: string | undefined) =>
  !selector ||
  selector.split(',').every((term) => {
    const [k, v] = term.split('=');
    return labels?.[k ?? ''] === v;
  });

export interface Call {
  op: 'get' | 'list' | 'create' | 'replace' | 'delete' | 'exec' | 'version';
  kind?: string;
  namespace?: string | undefined;
  name?: string | undefined;
}

/**
 * An in-memory Kubernetes API: objects by kind, namespace and name; labels selectors; owner-reference garbage collection;
 * and a pretend controller that gives a Pod a Running status, makes the pod of a Sandbox, and answers a claim with a
 * Sandbox. Records every call and every object it was handed.
 */
export class FakeKube implements KubeApi {
  objects = new Map<string, KubeObject>();
  calls: Call[] = [];
  execs: { namespace: string; pod: string; container: string; command: string[]; stdin: string }[] =
    [];
  /** Kinds whose API is absent (a CRD that is not installed): every call answers 404. */
  missing = new Set<string>();
  /** Makes the next create of this kind fail. */
  failCreate: { kind: string; error: KubeError } | undefined;
  /** What a created pod does: `run` (Running), `pull-fail` (ImagePullBackOff), `pending`. */
  podBehavior: 'run' | 'pull-fail' | 'pending' = 'run';
  /** The fake controller answers claims (the warm pool). */
  controller = true;
  private uid = 0;
  private rv = 0;

  async version(): Promise<string> {
    this.calls.push({ op: 'version' });
    return 'v1.35.0-fake';
  }

  async get(kind: KubeKind, namespace: string | undefined, name: string) {
    this.calls.push({ op: 'get', kind: kind.kind, namespace, name });
    this.gone(kind);
    const o = this.objects.get(keyOf(kind, namespace, name));
    return o ? structuredClone(o) : undefined;
  }

  async list(kind: KubeKind, namespace: string | undefined, selector?: string) {
    this.calls.push({ op: 'list', kind: kind.kind, namespace });
    this.gone(kind);
    return [...this.objects.values()]
      .filter(
        (o) =>
          o.apiVersion === kind.apiVersion &&
          o.kind === kind.kind &&
          (namespace === undefined || o.metadata?.namespace === namespace) &&
          matches(o.metadata?.labels, selector),
      )
      .map((o) => structuredClone(o));
  }

  async create(body: KubeObject) {
    const kind = { apiVersion: body.apiVersion ?? '', kind: body.kind ?? '' };
    const ns = body.metadata?.namespace;
    const name = body.metadata?.name ?? '';
    this.calls.push({ op: 'create', kind: kind.kind, namespace: ns, name });
    this.gone(kind);
    if (this.failCreate?.kind === kind.kind) {
      const e = this.failCreate.error;
      this.failCreate = undefined;
      throw e;
    }
    if (this.objects.has(keyOf(kind, ns, name)))
      throw new KubeError(409, 'already exists', 'AlreadyExists');
    const stored = structuredClone(body);
    stored.metadata = {
      ...stored.metadata,
      uid: `uid-${++this.uid}`,
      resourceVersion: String(++this.rv),
    };
    this.objects.set(keyOf(kind, ns, name), stored);
    this.react(stored);
    return structuredClone(stored);
  }

  async replace(body: KubeObject) {
    const kind = { apiVersion: body.apiVersion ?? '', kind: body.kind ?? '' };
    const ns = body.metadata?.namespace;
    const name = body.metadata?.name ?? '';
    this.calls.push({ op: 'replace', kind: kind.kind, namespace: ns, name });
    const k = keyOf(kind, ns, name);
    const current = this.objects.get(k);
    if (!current) throw new KubeError(404, 'not found', 'NotFound');
    if (body.metadata?.resourceVersion !== current.metadata?.resourceVersion)
      throw new KubeError(409, 'the object has been modified', 'Conflict');
    const stored = structuredClone(body);
    stored.metadata = {
      ...stored.metadata,
      uid: current.metadata?.uid,
      resourceVersion: String(++this.rv),
    };
    if (current.status && !stored.status) stored.status = current.status;
    this.objects.set(k, stored);
    return structuredClone(stored);
  }

  async delete(kind: KubeKind, namespace: string | undefined, name: string) {
    this.calls.push({ op: 'delete', kind: kind.kind, namespace, name });
    this.gone(kind);
    const k = keyOf(kind, namespace, name);
    const o = this.objects.get(k);
    if (!o) return false;
    this.objects.delete(k);
    // Garbage collection by owner reference.
    for (const [ck, child] of [...this.objects])
      if (child.metadata?.ownerReferences?.some((r) => r.uid === o.metadata?.uid)) {
        this.objects.delete(ck);
        await this.deleteChildren(child);
      }
    return true;
  }

  async exec(t: {
    namespace: string;
    pod: string;
    container: string;
    command: string[];
    stdin: string;
  }) {
    this.calls.push({ op: 'exec', namespace: t.namespace, name: t.pod });
    this.execs.push(structuredClone(t));
  }

  // ---- test helpers -------------------------------------------------------------------------------------------

  all(kind: string, namespace?: string): KubeObject[] {
    return [...this.objects.values()].filter(
      (o) => o.kind === kind && (namespace === undefined || o.metadata?.namespace === namespace),
    );
  }
  one(kind: string, namespace?: string): KubeObject {
    const found = this.all(kind, namespace);
    if (found.length !== 1) throw new Error(`expected one ${kind}, found ${found.length}`);
    return found[0]!;
  }
  createdKinds(): string[] {
    return this.calls.filter((c) => c.op === 'create').map((c) => c.kind ?? '');
  }
  put(o: KubeObject): void {
    const kind = { apiVersion: o.apiVersion ?? '', kind: o.kind ?? '' };
    this.objects.set(keyOf(kind, o.metadata?.namespace, o.metadata?.name ?? ''), {
      ...structuredClone(o),
      metadata: { ...o.metadata, uid: `uid-${++this.uid}`, resourceVersion: String(++this.rv) },
    });
  }

  private gone(kind: KubeKind): void {
    if (this.missing.has(kind.kind)) throw new KubeError(404, `no kind ${kind.kind}`, 'NotFound');
  }

  private async deleteChildren(parent: KubeObject): Promise<void> {
    for (const [ck, child] of [...this.objects])
      if (child.metadata?.ownerReferences?.some((r) => r.uid === parent.metadata?.uid)) {
        this.objects.delete(ck);
        await this.deleteChildren(child);
      }
  }

  /** The pretend controllers. */
  private react(o: KubeObject): void {
    if (o.kind === 'Pod') this.settle(o);
    if (o.kind === 'Sandbox') {
      const tpl = (o.spec?.['podTemplate'] ?? {}) as {
        metadata?: KubeObject['metadata'];
        spec?: unknown;
      };
      const pod: KubeObject = {
        apiVersion: 'v1',
        kind: 'Pod',
        metadata: {
          name: o.metadata?.name,
          namespace: o.metadata?.namespace,
          labels: { ...tpl.metadata?.labels },
          annotations: { ...tpl.metadata?.annotations },
          ownerReferences: [
            {
              apiVersion: o.apiVersion ?? '',
              kind: 'Sandbox',
              name: o.metadata?.name ?? '',
              uid: o.metadata?.uid ?? '',
            },
          ],
          uid: `uid-${++this.uid}`,
          resourceVersion: String(++this.rv),
        },
        spec: tpl.spec as Record<string, unknown>,
      };
      this.objects.set(
        keyOf({ apiVersion: 'v1', kind: 'Pod' }, pod.metadata?.namespace, pod.metadata?.name ?? ''),
        pod,
      );
      this.settle(pod);
    }
    if (o.kind === 'SandboxClaim' && this.controller) {
      // A claim is answered with a pre-started sandbox from the pool: no runner labels, waiting for its join file.
      const ns = o.metadata?.namespace;
      const name = `warm-${o.metadata?.name}`;
      const sandbox: KubeObject = {
        apiVersion: 'agents.x-k8s.io/v1beta1',
        kind: 'Sandbox',
        metadata: {
          name,
          namespace: ns,
          annotations: { 'agents.x-k8s.io/pod-name': name },
          ownerReferences: [
            {
              apiVersion: o.apiVersion ?? '',
              kind: 'SandboxClaim',
              name: o.metadata?.name ?? '',
              uid: o.metadata?.uid ?? '',
            },
          ],
          uid: `uid-${++this.uid}`,
          resourceVersion: String(++this.rv),
        },
        spec: {},
      };
      this.objects.set(
        keyOf({ apiVersion: sandbox.apiVersion!, kind: 'Sandbox' }, ns, name),
        sandbox,
      );
      const pod: KubeObject = {
        apiVersion: 'v1',
        kind: 'Pod',
        metadata: {
          name,
          namespace: ns,
          labels: { 'app.kubernetes.io/managed-by': 'krama' },
          ownerReferences: [
            {
              apiVersion: sandbox.apiVersion!,
              kind: 'Sandbox',
              name,
              uid: sandbox.metadata?.uid ?? '',
            },
          ],
          uid: `uid-${++this.uid}`,
          resourceVersion: String(++this.rv),
        },
        status: { phase: 'Running' },
      };
      this.objects.set(keyOf({ apiVersion: 'v1', kind: 'Pod' }, ns, name), pod);
      o.status = { sandbox: { name } };
    }
  }

  private settle(pod: KubeObject): void {
    if (this.podBehavior === 'run') pod.status = { phase: 'Running' };
    else if (this.podBehavior === 'pending')
      pod.status = {
        phase: 'Pending',
        conditions: [
          {
            type: 'PodScheduled',
            status: 'False',
            reason: 'Unschedulable',
            message: '0/1 nodes are available',
          },
        ],
      };
    else
      pod.status = {
        phase: 'Pending',
        containerStatuses: [
          {
            name: 'runner',
            state: { waiting: { reason: 'ImagePullBackOff', message: 'pull access denied' } },
          },
        ],
      };
  }
}

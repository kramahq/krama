/**
 * The few Kubernetes operations the adapter needs, as plain functions over plain objects. `client.ts` implements them
 * with `@kubernetes/client-node`; the tests implement them in memory. Nothing else in the package touches a client.
 */

/** A kind of object: the API version (`v1`, `networking.k8s.io/v1`, `agents.x-k8s.io/v1beta1`) and its kind. */
export interface KubeKind {
  apiVersion: string;
  kind: string;
}

export interface KubeObject {
  apiVersion?: string;
  kind?: string;
  metadata?: {
    name?: string;
    namespace?: string;
    uid?: string;
    resourceVersion?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    creationTimestamp?: string;
    deletionTimestamp?: string;
    ownerReferences?: {
      apiVersion: string;
      kind: string;
      name: string;
      uid: string;
      controller?: boolean;
      blockOwnerDeletion?: boolean;
    }[];
  };
  spec?: Record<string, unknown>;
  status?: Record<string, unknown>;
  [key: string]: unknown;
}

/** An error from the API server (or from reaching it). `status` is the HTTP status, 0 when nothing answered. */
export class KubeError extends Error {
  override name = 'KubeError';
  constructor(
    readonly status: number,
    message: string,
    /** The API's reason (`AlreadyExists`, `NotFound`, `Forbidden`, ...) when it gave one. */
    readonly reason?: string,
  ) {
    super(message);
  }
  get notFound(): boolean {
    return this.status === 404;
  }
  get conflict(): boolean {
    return this.status === 409;
  }
}

export interface KubeApi {
  /** The server's version, to prove the cluster answers and the credentials work. */
  version(): Promise<string>;
  /** `undefined` when the object does not exist. */
  get(kind: KubeKind, namespace: string | undefined, name: string): Promise<KubeObject | undefined>;
  /** Objects with these labels, in one namespace or (when `namespace` is absent) in all of them. */
  list(
    kind: KubeKind,
    namespace: string | undefined,
    labelSelector?: string,
  ): Promise<KubeObject[]>;
  /** Throws `KubeError` with `conflict` when it exists already. */
  create(body: KubeObject): Promise<KubeObject>;
  /** Replaces the object; `body.metadata.resourceVersion` must be the current one. */
  replace(body: KubeObject): Promise<KubeObject>;
  /** Deletes; resolves `false` when it was already gone. */
  delete(kind: KubeKind, namespace: string | undefined, name: string): Promise<boolean>;
  /**
   * Runs a command in a container and gives it `stdin`. Rejects when the command exits non-zero. Used once per warm
   * sandbox, to hand the runner its join token without it passing through any object in the API.
   */
  exec(target: {
    namespace: string;
    pod: string;
    container: string;
    command: string[];
    stdin: string;
  }): Promise<void>;
}

export const V1 = {
  namespace: { apiVersion: 'v1', kind: 'Namespace' },
  pod: { apiVersion: 'v1', kind: 'Pod' },
  secret: { apiVersion: 'v1', kind: 'Secret' },
  resourceQuota: { apiVersion: 'v1', kind: 'ResourceQuota' },
  limitRange: { apiVersion: 'v1', kind: 'LimitRange' },
  networkPolicy: { apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy' },
  roleBinding: { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding' },
  podDisruptionBudget: { apiVersion: 'policy/v1', kind: 'PodDisruptionBudget' },
} as const satisfies Record<string, KubeKind>;

/** The agent-sandbox kinds. The API versions are options of the adapter, because the project is still moving. */
export interface SandboxKinds {
  sandbox: KubeKind;
  template: KubeKind;
  warmPool: KubeKind;
  claim: KubeKind;
}

export const DEFAULT_SANDBOX_API = 'agents.x-k8s.io/v1beta1';
export const DEFAULT_EXTENSIONS_API = 'extensions.agents.x-k8s.io/v1beta1';

export function sandboxKinds(
  sandboxApi = DEFAULT_SANDBOX_API,
  extensionsApi = DEFAULT_EXTENSIONS_API,
): SandboxKinds {
  return {
    sandbox: { apiVersion: sandboxApi, kind: 'Sandbox' },
    template: { apiVersion: extensionsApi, kind: 'SandboxTemplate' },
    warmPool: { apiVersion: extensionsApi, kind: 'SandboxWarmPool' },
    claim: { apiVersion: extensionsApi, kind: 'SandboxClaim' },
  };
}

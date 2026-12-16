import { PassThrough } from 'node:stream';
import {
  ApiException,
  Exec,
  KubeConfig,
  KubernetesObjectApi,
  VersionApi,
  type KubernetesObject,
  type V1Status,
} from '@kubernetes/client-node';
import { KubeError, type KubeApi, type KubeKind, type KubeObject } from './kube-api.js';

export interface ClientOptions {
  /** A kubeconfig file. Absent: `KUBECONFIG`, then `~/.kube/config`, then the pod's own service account. */
  kubeconfig?: string;
  /** The kubeconfig context to use. Absent: the file's current one. */
  context?: string;
  /** Use the service account of the pod this server runs in, whatever else is set. */
  inCluster?: boolean;
}

/** Loads the connection settings. Throws `KubeError(0)` with a plain message when there are none. */
export function loadKubeConfig(o: ClientOptions = {}): KubeConfig {
  const kc = new KubeConfig();
  try {
    if (o.inCluster) kc.loadFromCluster();
    else if (o.kubeconfig) kc.loadFromFile(o.kubeconfig);
    else kc.loadFromDefault();
    if (o.context) kc.setCurrentContext(o.context);
  } catch (e) {
    throw new KubeError(
      0,
      `Cannot load the Kubernetes configuration: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (!kc.getCurrentCluster())
    throw new KubeError(0, 'Cannot load the Kubernetes configuration: no cluster is selected');
  return kc;
}

/** A `KubeApi` over a real cluster. */
export function createKubeApi(config: KubeConfig): KubeApi {
  const objects = KubernetesObjectApi.makeApiClient(config);
  const versions = config.makeApiClient(VersionApi);
  const exec = new Exec(config);

  const wrap = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      throw toKubeError(e);
    }
  };
  const header = (kind: KubeKind, namespace: string | undefined, name: string) =>
    ({
      apiVersion: kind.apiVersion,
      kind: kind.kind,
      metadata: { name, ...(namespace ? { namespace } : {}) },
    }) as KubernetesObject & { metadata: { name: string; namespace?: string } };

  return {
    version: () => wrap(async () => (await versions.getCode()).gitVersion),
    async get(kind, namespace, name) {
      try {
        return (await objects.read(header(kind, namespace, name))) as KubeObject;
      } catch (e) {
        const err = toKubeError(e);
        if (err.notFound) return undefined;
        throw err;
      }
    },
    list: (kind, namespace, labelSelector) =>
      wrap(async () => {
        const out: KubeObject[] = [];
        let token: string | undefined;
        do {
          const page = await objects.list(
            kind.apiVersion,
            kind.kind,
            namespace,
            undefined,
            undefined,
            undefined,
            undefined,
            labelSelector,
            500,
            token,
          );
          // The list answers items without apiVersion and kind; the rest of the adapter reads them.
          for (const item of page.items) out.push({ ...kind, ...item } as KubeObject);
          token = page.metadata?._continue || undefined;
        } while (token);
        return out;
      }),
    create: (body) =>
      wrap(async () => (await objects.create(body as KubernetesObject)) as KubeObject),
    replace: (body) =>
      wrap(async () => (await objects.replace(body as KubernetesObject)) as KubeObject),
    async delete(kind, namespace, name) {
      try {
        await objects.delete(
          header(kind, namespace, name),
          undefined,
          undefined,
          undefined,
          undefined,
          'Background',
        );
        return true;
      } catch (e) {
        const err = toKubeError(e);
        if (err.notFound) return false;
        throw err;
      }
    },
    exec: (t) =>
      wrap(
        () =>
          new Promise<void>((resolve, reject) => {
            const stdin = new PassThrough();
            const stderr = new PassThrough();
            let errText = '';
            stderr.on('data', (c: Buffer) => {
              errText = (errText + c.toString('utf8')).slice(-400);
            });
            exec
              .exec(
                t.namespace,
                t.pod,
                t.container,
                t.command,
                null,
                stderr,
                stdin,
                false,
                (status: V1Status) => {
                  if (status.status === 'Success') resolve();
                  else
                    reject(
                      new KubeError(
                        500,
                        `Command in ${t.pod} failed${status.message ? `: ${status.message}` : ''}${errText ? ` (${errText.trim()})` : ''}`,
                      ),
                    );
                },
              )
              .then((ws) => {
                ws.on('error', (e) => reject(toKubeError(e)));
                // The value goes down the socket and nowhere else.
                stdin.end(t.stdin);
              })
              .catch((e: unknown) => reject(toKubeError(e)));
          }),
      ),
  };
}

function toKubeError(e: unknown): KubeError {
  if (e instanceof KubeError) return e;
  if (e instanceof ApiException) {
    const body = e.body as { message?: string; reason?: string } | string | undefined;
    const parsed =
      typeof body === 'string'
        ? safeJson(body)
        : (body as { message?: string; reason?: string } | undefined);
    return new KubeError(e.code, parsed?.message ?? e.message, parsed?.reason);
  }
  const code = (e as { statusCode?: number; code?: number | string })?.statusCode;
  if (typeof code === 'number') return new KubeError(code, (e as Error).message);
  return new KubeError(0, e instanceof Error ? e.message : String(e));
}

function safeJson(text: string): { message?: string; reason?: string } | undefined {
  try {
    return JSON.parse(text) as { message?: string; reason?: string };
  } catch {
    return { message: text.slice(0, 300) };
  }
}

import { describe, expect, it } from 'vitest';
import {
  KubernetesProvisioner,
  V1,
  createKubeApi,
  loadKubeConfig,
  namespaceFor,
} from '../src/index.js';

/**
 * Against a real cluster. Runs only with KRAMA_SLOW_TESTS=1 and KRAMA_TEST_KUBECONFIG naming a kubeconfig (and optionally
 * KRAMA_TEST_K8S_CONTEXT); it is skipped otherwise. It uses a small public image in place of the runner image (set
 * KRAMA_TEST_K8S_IMAGE to use another) that just sleeps, no runtime class unless KRAMA_TEST_K8S_RUNTIME_CLASS is set, and
 * a namespace of its own that it removes when it is done. It checks what the cluster really recorded: that the namespace
 * exists with its quota and policies, that the pod is locked down as asked, that the join token is in no object but the
 * Secret, and that release and recovery leave nothing behind.
 */
const kubeconfig = process.env['KRAMA_TEST_KUBECONFIG'];
const enabled = process.env['KRAMA_SLOW_TESTS'] === '1' && !!kubeconfig;
const image = process.env['KRAMA_TEST_K8S_IMAGE'] ?? 'busybox:1.37';
const runtimeClass = process.env['KRAMA_TEST_K8S_RUNTIME_CLASS'];
const TOKEN = 'krj1.slow-test-token-value.mac';

describe.skipIf(!enabled)('KubernetesProvisioner on a real cluster', () => {
  it('sets up an organisation, starts a locked-down pod, and removes everything', async () => {
    const config = loadKubeConfig({
      kubeconfig: kubeconfig!,
      ...(process.env['KRAMA_TEST_K8S_CONTEXT']
        ? { context: process.env['KRAMA_TEST_K8S_CONTEXT'] }
        : {}),
    });
    const api = createKubeApi(config);
    const orgId = `org_slow_${Date.now().toString(36)}`;
    const namespace = namespaceFor('krama-slow', orgId);
    const p = new KubernetesProvisioner({
      image,
      controlUrl: 'ws://192.0.2.1:4747/none',
      tokens: { mint: () => TOKEN },
      // There is no runner in the test image: the pod is up when it runs, which is all this test needs.
      connections: { whenConnected: async () => undefined },
      api,
      owner: 'krama-slow-test',
      namespacePrefix: 'krama-slow',
      runtimeClassName: runtimeClass ?? null,
      imagePullPolicy: 'IfNotPresent',
      connectTimeoutMs: 120_000,
      egress: { controlPlane: { cidrs: ['192.0.2.1'], ports: [4747] } },
      resources: {
        defaults: { cpus: 0.1, memoryMb: 64, pids: 64, workspaceMb: 64, lifetimeSec: 300 },
        ceilings: { cpus: 0.5, memoryMb: 128, pids: 128, workspaceMb: 128, lifetimeSec: 600 },
      },
    });
    await p.check();
    try {
      const lease = await p.acquire({ orgId, runId: 'run_slow' });
      const [, , name] = lease.handle.split('/');
      const pod = await api.get(V1.pod, namespace, name!);
      expect(pod).toBeDefined();
      const spec = pod!.spec as {
        automountServiceAccountToken: boolean;
        containers: { securityContext: Record<string, unknown> }[];
      };
      expect(spec.automountServiceAccountToken).toBe(false);
      expect(spec.containers[0]?.securityContext).toMatchObject({
        allowPrivilegeEscalation: false,
        readOnlyRootFilesystem: true,
      });
      const policies = await api.list(V1.networkPolicy, namespace);
      expect(policies.length).toBeGreaterThanOrEqual(2);
      expect(await api.list(V1.resourceQuota, namespace)).toHaveLength(1);
      // The token is in the Secret and nowhere else.
      expect(JSON.stringify(pod)).not.toContain(TOKEN);
      expect(await api.list(V1.secret, namespace)).toHaveLength(1);

      await p.release(lease);
      expect(await api.get(V1.pod, namespace, name!)).toBeUndefined();
      expect(await api.list(V1.secret, namespace)).toHaveLength(0);
      expect((await p.recover()).failed).toEqual([]);
    } finally {
      await api.delete(V1.namespace, undefined, namespace).catch(() => undefined);
    }
  });
});

// Encodes the dependency rule from the architecture (monorepo layout, section 3).
const pkg = (names) => `^packages/(${names.join('|')})/`;
const adapters = [
  'store',
  'artifacts-fs',
  'agents',
  'pack',
  'git',
  'skills',
  'work-items',
  'scheduler',
  'builder',
  'gateway',
  // The runner hub imports contract and engine, plus protocol/* (allowed to every package): no other package.
  'runner-hub',
  // Creates sandbox containers for the engine's RunnerProvisioner port: engine only, plain HTTP to the Docker socket.
  'provisioner-docker',
  // Creates sandboxes on Kubernetes for the same port: engine only, plus the Kubernetes client library.
  'provisioner-kubernetes',
];
const deepAdapters = ['orchestrator-mcp', 'memory', 'testing'];
// Everything internal a package may not import, by zone (ADR-0037). protocol/ is allowed to every package.
const ALL_BUT_CONTRACT_ENGINE = '^(packages/(?!contract/|engine/)|apps/|runner/|ee/)';
const ALL_BUT_CONTRACT_SDK = '^(packages/(?!contract/|sdk/)|apps/|runner/|ee/|protocol/)';
const ALL_BUT_CONTRACT_SDK_APPS =
  '^(packages/(?!contract/|sdk/)|apps/(?!ui/|cli/|mock/)|runner/|ee/|protocol/)';
// Owner decision (ADR-0037): apps/cli is the local distribution and bundles the server, so it is explicitly
// allowed to import apps/server and the pack, git and runner/* packages, in addition to sdk and contract.
// This is the single named exception; apps/ui and apps/mock stay sdk + contract only.
// Forbidden for cli: every other package, every other app, ee/ and protocol/ (runner/ and apps/server are allowed).
const ALL_BUT_CLI_ALLOWED =
  '^(packages/(?!contract/|sdk/|pack/|git/)|apps/(?!cli/|server/)|ee/|protocol/)';
// `pathNot` defaults to the `from` zone (intra-zone imports are fine). Pass an explicit one to narrow it, e.g. a
// capture-group path so that each adapter package is its own island rather than the whole adapter set.
const forbid = (name, from, toList, comment, pathNot = from) => ({
  name,
  comment,
  severity: 'error',
  from: { path: from },
  to: { path: toList, pathNot },
});

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    forbid(
      'contract-imports-nothing-internal',
      pkg(['contract']),
      '^(packages|apps|protocol|runner|ee)/',
      'contract imports nothing internal',
    ),
    forbid(
      'engine-imports-contract-only',
      pkg(['engine']),
      ALL_BUT_CONTRACT_ENGINE,
      'engine imports contract only',
    ),
    forbid(
      'adapters-isolated',
      `^packages/(${adapters.join('|')})/`,
      // Includes the other adapters (and protocol/ is allowed, see ALL_BUT_CONTRACT_ENGINE).
      ALL_BUT_CONTRACT_ENGINE,
      'adapters import contract and engine only, never each other',
      '^packages/$1/',
    ),
    forbid(
      'deep-adapters-isolated',
      `^packages/(${deepAdapters.join('|')})/`,
      ALL_BUT_CONTRACT_ENGINE,
      'orchestrator-mcp, memory and testing import contract and engine only, never each other or an adapter',
      '^packages/$1/',
    ),
    forbid(
      'sdk-imports-contract-only',
      pkg(['sdk']),
      ALL_BUT_CONTRACT_SDK,
      'sdk imports contract only',
    ),
    forbid(
      'ui-mock-use-sdk-and-contract',
      '^apps/(ui|mock)/',
      ALL_BUT_CONTRACT_SDK_APPS,
      'ui and mock import sdk and contract only',
    ),
    forbid(
      'cli-distribution-exception',
      '^apps/cli/',
      ALL_BUT_CLI_ALLOWED,
      'cli is the local distribution (ADR-0037, owner decision): it imports sdk, contract, apps/server and the pack, git and runner/* packages, nothing else',
    ),
    {
      name: 'no-cross-app-imports',
      severity: 'error',
      // apps/cli is exempt here and governed by cli-distribution-exception (it may import apps/server, ADR-0037).
      from: { path: '^apps/(?!cli/)([^/]+)/' },
      to: { path: '^apps/([^/]+)/', pathNot: '^apps/$1/' },
      comment: 'apps never import each other (apps/cli to apps/server is the named exception)',
    },
    forbid(
      'protocol-imports-nothing-internal',
      '^protocol/',
      '^(packages|apps|runner|ee)/',
      'protocol/* imports nothing internal (zod and other third-party packages only)',
    ),
    forbid(
      'runner-imports-protocol-only',
      '^runner/',
      '^(packages|apps|ee)/',
      'runner/* imports protocol/* only',
    ),
    forbid(
      'packages-never-import-runner-or-ee',
      '^packages/',
      '^(runner|ee)/',
      'packages/* never import runner/* or ee/*',
    ),
    forbid(
      'ee-imports-packages-only',
      '^ee/',
      '^(apps|runner|protocol)/',
      'ee/* imports packages/* only',
    ),
    {
      name: 'only-server-wires-runner-and-ee',
      severity: 'error',
      // apps/cli is exempt for runner/* only (ADR-0037 owner decision); its ee/ imports are rejected by
      // cli-distribution-exception.
      from: { path: '^apps/', pathNot: '^apps/(server|cli)/' },
      to: { path: '^(runner|ee)/' },
      comment: 'only apps/server (and apps/cli, runner/* only) may wire runner/* and ee/*',
    },
    {
      name: 'no-circular',
      severity: 'error',
      from: {},
      // Runtime cycles only: a cycle that goes through an `import type` edge is erased at compile time.
      to: { circular: true, viaOnly: { dependencyTypesNot: ['type-only'] } },
      comment: 'no runtime import cycles',
    },
  ],
  options: {
    tsConfig: { fileName: 'tsconfig.base.json' },
    // Workspace packages resolve through the pnpm symlink to <zone>/<pkg>/dist/. Resolve them (so every rule
    // sees the edge) but never traverse into build output: dist is a terminal node, not a source.
    doNotFollow: { path: ['node_modules', '(^|/)dist/'] },
    // The npm bundles of the published packages (scripts/bundle-package.mjs) are build output too.
    exclude: { path: '(^|/)bundle/' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'types', 'default'],
    },
  },
};

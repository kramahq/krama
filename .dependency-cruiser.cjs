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
];
const deepAdapters = ['orchestrator-mcp', 'memory', 'testing'];
// Everything internal a package may not import, by zone (ADR-0037). protocol/ is allowed to every package.
const ALL_BUT_CONTRACT_ENGINE = '^(packages/(?!contract/|engine/)|apps/|runner/|ee/)';
const ALL_BUT_CONTRACT_SDK = '^(packages/(?!contract/|sdk/)|apps/|runner/|ee/|protocol/)';
const ALL_BUT_CONTRACT_SDK_APPS =
  '^(packages/(?!contract/|sdk/)|apps/(?!ui/|cli/|mock/)|runner/|ee/|protocol/)';
const forbid = (name, from, toList, comment) => ({
  name,
  comment,
  severity: 'error',
  from: { path: from },
  to: { path: toList, pathNot: from },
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
      pkg(adapters),
      ALL_BUT_CONTRACT_ENGINE,
      'adapters import contract and engine only, never each other',
    ),
    forbid(
      'deep-adapters-isolated',
      pkg(deepAdapters),
      ALL_BUT_CONTRACT_ENGINE,
      'orchestrator-mcp, memory and testing import contract and engine only',
    ),
    forbid(
      'sdk-imports-contract-only',
      pkg(['sdk']),
      ALL_BUT_CONTRACT_SDK,
      'sdk imports contract only',
    ),
    forbid(
      'ui-cli-mock-use-sdk-and-contract',
      '^apps/(ui|cli|mock)/',
      ALL_BUT_CONTRACT_SDK_APPS,
      'ui, cli and mock import sdk and contract only',
    ),
    {
      name: 'no-cross-app-imports',
      severity: 'error',
      from: { path: '^apps/([^/]+)/' },
      to: { path: '^apps/([^/]+)/', pathNot: '^apps/$1/' },
      comment: 'apps never import each other',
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
      from: { path: '^apps/', pathNot: '^apps/server/' },
      to: { path: '^(runner|ee)/' },
      comment: 'only apps/server may wire runner/* and ee/*',
    },
    { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
  ],
  options: {
    tsConfig: { fileName: 'tsconfig.base.json' },
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)dist/' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'types', 'default'],
    },
  },
};

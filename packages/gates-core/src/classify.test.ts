import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { type ChangedPath, classify, detectTamper, globToRegExp, landingTiers } from './classify';
import fixtures from './landing-tiers.fixtures.json';

const file = (path: string): ChangedPath => ({
  path,
  previousPath: null,
  mode: 'file',
  modeChanged: false,
});

describe('classify: fixture table (F3)', () => {
  it.each(fixtures)('$name', ({ paths, expected }) => {
    expect(classify(paths as ChangedPath[], landingTiers)).toBe(expected);
  });

  it('has a fixture for every human-only and protected pattern', () => {
    const touched = fixtures.flatMap((f) => f.paths.map((p) => p.path));
    for (const pattern of [...landingTiers.humanOnlyPatterns, ...landingTiers.protectedPatterns]) {
      expect(
        touched.some((path) => globToRegExp(pattern).test(path)),
        pattern
      ).toBe(true);
    }
  });
});

// agents/plans/software-factory/02-execution.md: file ownership (lanes C0, E, H, J, K, N, P, O)
// and swarm rule 9. A trailing slash is a directory.
const D = 'apps/emdash-desktop';
const DS = `${D}/src`;
const F = `${DS}/core/features`;
const C = 'packages/core/src';
const WS = 'apps/workspace-server';
const BC = 'packages/brain-core/src';
const OWNED = [
  // C0
  `${C}/runtimes/factory/`,
  `${BC}/types.ts`,
  `${BC}/state-machine.ts`,
  `${DS}/core/primitives/app-identity/api/fork-flags.ts`,
  `${F}/landing/`,
  `${F}/brain/`,
  'packages/core/package.json',
  `${DS}/core/manifests/`,
  `${F}/intake/`,
  `${F}/escalations/`,
  `${WS}/src/factory/`,
  `${WS}/src/commands/`,
  `${WS}/src/index.ts`,
  `${WS}/src/config.ts`,
  // E
  `${DS}/core/services/notifications/`,
  `${C}/runtimes/acp/node/session/permission-broker.ts`,
  // H
  'docs/THREAT-MODEL.md',
  '.github/',
  'tooling/scripts/',
  'tooling/git-hooks/',
  'CONTRIBUTING.md',
  `${F}/exec-runs/`,
  `${C}/primitives/agent-env/`,
  `${F}/github/`,
  `${F}/gates/`,
  `${DS}/core/primitives/project-settings/api/effective-settings.ts`,
  `${D}/electron-builder.config.ts`,
  `${DS}/main/`,
  'packages/gates-core/src/',
  // J
  `${BC}/`,
  `${F}/issues/node/`,
  'packages/plugins/src/issues/',
  // K
  `${F}/lanes/`,
  `${DS}/core/services/pull-requests/`,
  // N
  'packages/wire/src/api/transports/websocket.ts',
  `${WS}/package.json`,
  `${F}/machines/node/factory-identity/`,
  // O
  `${WS}/host-setup/`,
  `${WS}/image/`,
  `${WS}/src/daemon/`,
  `${WS}/docs/`,
  '.github/workflows/release-workspace-server.yml',
  'docs/zephyr-host.md',
];

describe('lane-owned and security paths are never low', () => {
  it.each(OWNED)('%s', (owned) => {
    const probes = owned.endsWith('/')
      ? ['x.ts', 'a/b/x.tsx', 'x.css'].map((leaf) => owned + leaf)
      : [owned];
    for (const probe of probes) {
      expect(classify([file(probe)], landingTiers), probe).not.toBe('low');
    }
  });
});

describe('security trees outside lane ownership are never low', () => {
  it.each([
    'apps/emdash-desktop/src/core/features/projects/node/settings/providers/db-project-settings-provider.ts',
    'apps/emdash-desktop/src/core/features/projects/api/node/settings/effective-settings.ts',
    'packages/plugins/src/agents/impl/claude/index.ts',
    'packages/core/src/services/agent-plugins/host.ts',
    'packages/core/src/runtimes/scripts/node/runtime.ts',
    'packages/core/src/runtimes/git/node/exec/git-exec.ts',
    'packages/core/src/runtimes/agent-config/node/runtime/install.ts',
    'packages/core/src/runtimes/workspace-registry/node/runtime.ts',
    'packages/core/src/runtimes/automations/node/runtime.ts',
    'apps/emdash-desktop/src/core/services/hosts/node/workspace-server/provision/installer.ts',
    'apps/workspace-server/src/wire/serve-socket.ts',
    'apps/workspace-server/src/api/worktree-guard.ts',
    'apps/workspace-server/src/runtime/x.ts',
    'packages/core/src/workspace-server/x.ts',
  ])('%s', (path) => {
    expect(classify([file(path)], landingTiers)).toBe('human_only');
  });
});

describe('CODEOWNERS', () => {
  const codeowners = readFileSync(new URL('../../../.github/CODEOWNERS', import.meta.url), 'utf8');

  it('mirrors every security-sensitive entry into protectedPatterns', () => {
    const section = codeowners.split('# BEGIN security-sensitive')[1].split('# END')[0];
    const owned = section
      .split('\n')
      .filter((line) => line.startsWith('/'))
      .map((line) => line.split(/\s+/)[0].slice(1).replace(/\/$/, '/**'));
    expect(owned.length).toBeGreaterThan(10);
    expect(landingTiers.protectedPatterns).toEqual(owned);
  });
});

describe('detectTamper', () => {
  const change = (path: string, addedLines: string[] = [], deleted = false) => ({
    path,
    previousPath: null,
    deleted,
    addedLines,
  });

  it('passes ordinary code and test edits', () => {
    expect(
      detectTamper([
        change('packages/ui/src/a.ts', ['list.only(1)']),
        change('packages/ui/src/a.test.ts', ["it('skips nothing', () => {})"]),
        change('packages/ui/src/old.ts', [], true),
      ])
    ).toEqual([]);
  });

  it('flags deleted tests and tests renamed away', () => {
    expect(detectTamper([change('packages/ui/src/a.test.ts', [], true)])).toHaveLength(1);
    expect(
      detectTamper([
        { ...change('packages/ui/src/a.ts'), previousPath: 'packages/ui/src/a.test.ts' },
      ])
    ).toHaveLength(1);
  });

  it.each(['a.spec.ts', 'a.test.ts.bak', 'a.test.disabled.ts', '__tests__/a.ts', 'tests/a.ts'])(
    'flags a test renamed to %s',
    (to) => {
      const renamed = { ...change(`src/${to}`), previousPath: 'src/a.test.ts' };
      expect(detectTamper([renamed])).toEqual(['test file removed: src/a.test.ts']);
    }
  );

  it('passes a test renamed to another runnable test name', () => {
    const renamed = { ...change('src/b.test.tsx'), previousPath: 'src/a.test.ts' };
    expect(detectTamper([renamed])).toEqual([]);
  });

  it.each([
    "it.skip('x', f)",
    "  describe.only('x', f)",
    'test.skip.each([1])(f)',
    '.only(`x`)',
    'it.skipIf(true)(f)',
    "it.todo('x')",
  ])('flags added %s', (line) => {
    expect(detectTamper([change('packages/ui/src/a.test.ts', [line])])).toHaveLength(1);
  });

  it.each([
    '.github/workflows/ci.yml',
    'package.json',
    'packages/ui/vitest.config.ts',
    'apps/emdash-desktop/tsconfig.json',
    '.oxlintrc.json',
    'nx.json',
    'tooling/scripts/ci-ok.mjs',
    'packages/gates-core/src/rigor.ts',
  ])('flags gate config edit %s', (path) => {
    expect(detectTamper([change(path)])).toHaveLength(1);
  });
});

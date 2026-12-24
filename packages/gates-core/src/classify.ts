/**
 * Landing tiers (software-factory contracts §6). `landing-tiers.json` is the one source of truth;
 * the stage-D reader in `merge-pr.mjs` (H-09) must agree on `landing-tiers.fixtures.json`.
 *
 * The types mirror the desktop's frozen `features/landing/api/classify.ts`; the tier union is
 * structurally brain-core's `RiskTier`, so this package takes no dependency on it.
 */
import tiers from './landing-tiers.json';

export type LandingTier = 'low' | 'standard' | 'human_only';

export interface ChangedPath {
  path: string;
  /** Renames: both paths are classified. */
  previousPath: string | null;
  mode: 'file' | 'executable' | 'symlink' | 'submodule';
  modeChanged: boolean;
}

export interface LandingTiers {
  lowAllowPatterns: string[];
  humanOnlyPatterns: string[];
  protectedPatterns: string[];
}

export const landingTiers: LandingTiers = tiers;

/**
 * A repo-relative glob as an anchored regex: `**` crosses directories, `*` does not, and dot files
 * match like any other (unlike minimatch's default, which would let `.x.test.ts` slip through).
 * The `s` flag lets `**` cross newlines: git allows them in names, and `*` already matches them.
 */
export function globToRegExp(glob: string, flags = ''): RegExp {
  const source = glob.replace(/\*\*\/|\*\*|\*|[.+?^${}()|[\]\\]/g, (token) => {
    if (token === '**/') return '(?:.*/)?';
    if (token === '**') return '.*';
    if (token === '*') return '[^/]*';
    return `\\${token}`;
  });
  return new RegExp(`^${source}$`, `s${flags}`);
}

function matches(path: string, patterns: string[], flags?: string): boolean {
  return patterns.some((pattern) => globToRegExp(pattern, flags).test(path));
}

export function classify(paths: ChangedPath[], rules: LandingTiers): LandingTier {
  const names = paths.flatMap((p) => (p.previousPath ? [p.path, p.previousPath] : [p.path]));
  // Restrictive lists ignore case: on macOS `src/Main/x.ts` is written into `src/main/`.
  const humanOnly =
    paths.some((p) => p.modeChanged || p.mode === 'symlink' || p.mode === 'submodule') ||
    names.some((name) => matches(name, rules.humanOnlyPatterns, 'i'));
  if (humanOnly) return 'human_only';
  const low =
    names.length > 0 &&
    names.every(
      (name) =>
        matches(name, rules.lowAllowPatterns) && !matches(name, rules.protectedPatterns, 'i')
    );
  return low ? 'low' : 'standard';
}

export interface TamperChange {
  path: string;
  previousPath: string | null;
  deleted: boolean;
  /** Lines the diff adds, without the leading `+`. */
  addedLines: string[];
}

const TEST_FILES = ['**/*.test.*', '**/*.spec.*', '**/__tests__/**', '**/tests/**'];
/** Names every runner picks up; renaming away from these can stop a test running. */
const RUNNABLE_TEST = /\.test\.(?:ts|tsx|mjs)$/;
const GATE_CONFIG = [
  '.github/**',
  'tooling/**',
  'apps/*/tooling/**',
  'packages/gates-core/**',
  '**/package.json',
  '**/project.json',
  '**/tsconfig*.json',
  '**/vitest.config*',
  '**/vite.config*',
  '**/electron.vite.config.*',
  '**/.oxlintrc.json',
  '**/.oxfmtrc.json',
  '**/.emdash.json',
  'nx.json',
];
const DISABLED_TEST = /\.(?:skip|only|skipIf|todo)\s*[(.`]/;

/**
 * Ways a change can weaken its own checks: a deleted test file, a test newly skipped or focused, or
 * an edit to gate config. Returns one readable reason per finding; empty means clean.
 *
 * ponytail: line regex, so a skip inside a string in a test file is flagged too, and a test emptied
 * without `.skip` is not. Parse the AST if either starts to matter.
 */
export function detectTamper(changes: TamperChange[]): string[] {
  return changes.flatMap(({ path, previousPath, deleted, addedLines }) => {
    const reasons: string[] = [];
    const wasTest = matches(previousPath ?? path, TEST_FILES, 'i');
    const isTest = matches(path, TEST_FILES, 'i');
    const unrun =
      previousPath !== null && RUNNABLE_TEST.test(previousPath) && !RUNNABLE_TEST.test(path);
    if (unrun || (wasTest && (deleted || !isTest))) {
      reasons.push(`test file removed: ${previousPath ?? path}`);
    }
    if (isTest && addedLines.some((line) => DISABLED_TEST.test(line))) {
      reasons.push(`test skipped or focused: ${path}`);
    }
    const gate = [path, previousPath].find((p) => p && matches(p, GATE_CONFIG, 'i'));
    if (gate) reasons.push(`gate config edited: ${gate}`);
    return reasons;
  });
}

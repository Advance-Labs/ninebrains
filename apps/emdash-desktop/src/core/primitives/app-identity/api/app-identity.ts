type ImportMetaWithEnv = ImportMeta & { env?: { DEV?: boolean; VITE_BUILD?: string } };

const env = (import.meta as ImportMetaWithEnv).env;
const isDev = env?.DEV === true;
const isCanary = env?.VITE_BUILD === 'canary';
// Ninebrains: the dev-only profiling build (electron-builder.profiling.config.ts).
const isProfiling = env?.VITE_BUILD === 'profiling';

// Channel-independent brand for user-facing copy and generated names (branch prefixes, file
// names). Unlike PRODUCT_NAME / APP_NAME_LOWER these do not gain a "Canary" suffix.
export const BRAND_NAME = 'Ninebrains';
export const BRAND_SLUG = 'ninebrains';

export const APP_ID = isProfiling
  ? 'dev.advancelabs.ninebrains.profiling'
  : isCanary
    ? 'dev.advancelabs.ninebrains.canary'
    : 'dev.advancelabs.ninebrains';
export const PRODUCT_NAME = isProfiling
  ? 'Ninebrains Profiling'
  : isCanary
    ? 'Ninebrains Canary'
    : 'Ninebrains';
export const APP_NAME_LOWER = isProfiling
  ? 'ninebrains-profiling'
  : isCanary
    ? 'ninebrains-canary'
    : 'ninebrains';
export const USER_DATA_DIR_NAME = isDev
  ? 'ninebrains-dev'
  : isProfiling
    ? 'ninebrains-profiling'
    : isCanary
      ? 'ninebrains-canary'
      : 'ninebrains';
export const UPDATE_CHANNEL = isCanary ? 'v1-canary' : 'v1-stable';
export const ARTIFACT_PREFIX = isCanary ? 'ninebrains-canary' : 'ninebrains';
// Ninebrains publishes to GitHub Releases only; Emdash's R2 bucket (releases.emdash.sh) is unused.
export const R2_BASE_URL = 'https://github.com/Advance-Labs/ninebrains/releases/latest/download';
export const IS_CANARY = isCanary;
export const IS_PROFILING = isProfiling;
/** A build anyone can inspect: it must never read a release profile's secrets (C11). */
export const ISOLATED_SECRET_PREFIX = isDev || isProfiling ? 'dev:' : '';
export const COPYRIGHT =
  'Copyright © 2026 Advance Labs Inc. Portions © General Action, Inc. (Emdash, Apache-2.0).';

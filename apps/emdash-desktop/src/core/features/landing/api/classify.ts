/**
 * Landing tiers (software-factory contracts §6). Signature only: H-03 implements it in
 * gates-core. `canLand` belongs to stage D and is deliberately not declared here.
 */
import type { RiskTier } from '@ninebrains/brain-core/types';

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

export type ClassifyPaths = (paths: ChangedPath[], tiers: LandingTiers) => RiskTier;

/** Fake: everything needs a human. */
export const fakeClassify: ClassifyPaths = () => 'human_only';

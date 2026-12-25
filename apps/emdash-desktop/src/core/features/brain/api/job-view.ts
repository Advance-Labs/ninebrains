import type { Job } from '@ninebrains/brain-core';
import type { BrainJobView } from './schemas';

export function jobView(job: Job): BrainJobView {
  return {
    id: job.id,
    projectId: job.projectId,
    title: job.title,
    state: job.state,
    laneId: job.laneId,
    attempts: job.attempts,
    reason: job.reason,
    gates: job.gateSpec?.gates ?? [],
    createdByBrain: job.createdBy.kind === 'brain' ? job.createdBy.id : null,
    updatedAt: job.updatedAt,
    proposed: job.state === 'proposed' && job.source?.trusted === false,
    landing: job.landing
      ? {
          state: job.landing.state,
          ci: job.landing.ci,
          tier: job.landing.tier,
          reason: job.landing.reason,
        }
      : null,
  };
}

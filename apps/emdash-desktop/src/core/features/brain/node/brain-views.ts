import { cell, type Cell } from '@emdash/wire/state';
import type { Brain, DoneEntry, Note } from '@ninebrains/brain-core';
import {
  addressKey,
  OPEN_JOB_STATES,
  type BrainAddress,
  type BrainDispatcherView,
  type BrainDoneView,
  type BrainJobView,
  type BrainNoteView,
  type BrainSessionView,
  type BrainUnread,
} from '../api';
import { jobView } from '../api/job-view';
import { APP_IDENTITY } from './dispatcher';
import { isVerified } from './verification';

/** How many open jobs the cross-project view carries; open jobs, not lifetime history. */
const ALL_JOBS_LIMIT = 500;

export interface PanelCells {
  jobs: Cell<BrainJobView[]>;
  done: Cell<BrainDoneView[]>;
  notes: Cell<BrainNoteView[]>;
}

const LIST_LIMIT = 200;

export function noteView(note: Note): BrainNoteView {
  return {
    id: note.id,
    projectId: note.projectId,
    jobId: note.jobId,
    author: note.author,
    body: note.body,
    at: note.createdAt,
  };
}

export function doneView(brain: Brain, entry: DoneEntry, notes: readonly Note[]): BrainDoneView {
  const job = brain.store.getJob(entry.jobId);
  return {
    id: entry.id,
    jobId: entry.jobId,
    title: job?.title ?? entry.jobId,
    projectId: entry.projectId,
    laneId: entry.laneId,
    summary: entry.summary,
    artifacts: entry.artifacts,
    at: entry.at,
    // The gate runner records its verdict on the job; notes are the unwired fallback's record.
    verified: job?.result?.verification?.verified ?? isVerified(notes, entry.jobId),
  };
}

/**
 * Live read models over the Brain DB for the renderer. Cells are created on
 * first request and all of them are recomputed (coalesced) after any Brain
 * event, so the drawer, the side panels and the unread badge stay current.
 */
export class BrainViews {
  readonly unread: Cell<BrainUnread> = cell<BrainUnread>({});
  readonly sessions: Cell<BrainSessionView[]> = cell<BrainSessionView[]>([]);
  readonly dispatcher: Cell<BrainDispatcherView>;
  /** Every open or failed job, and done jobs whose landing is open, across every project. */
  readonly allJobs: Cell<BrainJobView[]> = cell<BrainJobView[]>([]);
  private readonly projects = new Map<string, PanelCells>();
  private readonly lanes = new Map<string, PanelCells>();
  private scheduled = false;
  private readonly off: () => void;

  constructor(
    private readonly brain: Brain,
    private readonly inboxes: () => BrainAddress[],
    private readonly dispatcherState: () => BrainDispatcherView,
    private readonly onError: (context: string, error: unknown) => void = () => {}
  ) {
    this.dispatcher = cell(dispatcherState());
    const offs = (['jobChanged', 'jobBlocked', 'messageSent', 'laneChanged'] as const).map((type) =>
      brain.events.on(type, () => this.schedule())
    );
    this.off = () => offs.forEach((unsubscribe) => unsubscribe());
  }

  dispose(): void {
    this.off();
  }

  project(projectId: string): PanelCells {
    let cells = this.projects.get(projectId);
    if (!cells) {
      cells = emptyPanel();
      this.projects.set(projectId, cells);
      this.fillProject(projectId, cells);
    }
    return cells;
  }

  lanePanel(laneId: string): PanelCells {
    let cells = this.lanes.get(laneId);
    if (!cells) {
      cells = emptyPanel();
      this.lanes.set(laneId, cells);
      this.fillLane(laneId, cells);
    }
    return cells;
  }

  setSessions(sessions: BrainSessionView[]): void {
    this.sessions.set(sessions);
    this.schedule();
  }

  /** Recomputes every live cell on the next microtask. */
  schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.refresh();
    });
  }

  refresh(): void {
    for (const [projectId, cells] of this.projects) this.fillProject(projectId, cells);
    for (const [laneId, cells] of this.lanes) this.fillLane(laneId, cells);
    this.dispatcher.set(this.dispatcherState());
    try {
      const open = this.brain.listJobs(APP_IDENTITY, {
        states: OPEN_JOB_STATES,
        limit: ALL_JOBS_LIMIT,
      });
      // ponytail: reads every closed job to keep the few that still need attention, and applies
      // no limit (oldest-first would drop the newest). Filter in the store if history gets slow.
      const closed = this.brain
        .listJobs(APP_IDENTITY, { states: ['done', 'failed'] })
        .filter(
          (job) =>
            job.state === 'failed' ||
            (job.landing && job.landing.state !== 'landed' && job.landing.state !== 'closed')
        );
      this.allJobs.set([...open, ...closed].map(jobView));
    } catch (error) {
      // Cross-project and unscoped: keep the last-known list rather than let one bad
      // record (or a closed DB mid-shutdown) abort the rest of this refresh, which
      // would otherwise also silently stop the unread badge below from updating.
      this.onError('brain: cross-project job list refresh failed', error);
    }
    const unread: BrainUnread = {};
    for (const address of this.inboxes()) {
      unread[addressKey(address)] = this.brain.store.listMessages({
        to: address,
        unreadOnly: true,
        limit: 500,
      }).length;
    }
    this.unread.set(unread);
  }

  private fillProject(projectId: string, cells: PanelCells): void {
    const brain = this.brain;
    const notes = brain.listNotes(APP_IDENTITY, { projectId, limit: LIST_LIMIT });
    cells.jobs.set(brain.listJobs(APP_IDENTITY, { projectId, limit: LIST_LIMIT }).map(jobView));
    cells.done.set(
      brain
        .listDone(APP_IDENTITY, { projectId, limit: LIST_LIMIT })
        .map((entry) => doneView(brain, entry, notes))
    );
    cells.notes.set(notes.map(noteView));
  }

  private fillLane(laneId: string, cells: PanelCells): void {
    const brain = this.brain;
    const projectId = brain.store.getLane(laneId)?.projectId;
    if (!projectId) {
      cells.jobs.set([]);
      cells.done.set([]);
      cells.notes.set([]);
      return;
    }
    const jobs = brain.listJobs(APP_IDENTITY, { laneId, limit: LIST_LIMIT });
    const jobIds = new Set(jobs.map((job) => job.id));
    const notes = brain.listNotes(APP_IDENTITY, { projectId, limit: LIST_LIMIT });
    const done = brain
      .listDone(APP_IDENTITY, { projectId, limit: LIST_LIMIT })
      .filter((entry) => entry.laneId === laneId);
    for (const entry of done) jobIds.add(entry.jobId);
    cells.jobs.set(jobs.filter((job) => job.state !== 'done').map(jobView));
    cells.done.set(done.map((entry) => doneView(brain, entry, notes)));
    cells.notes.set(
      notes
        .filter(
          (note) =>
            (note.author.kind === 'lane' && note.author.id === laneId) ||
            (note.jobId !== null && jobIds.has(note.jobId))
        )
        .map(noteView)
    );
  }
}

function emptyPanel(): PanelCells {
  return { jobs: cell<BrainJobView[]>([]), done: cell<BrainDoneView[]>([]), notes: cell([]) };
}

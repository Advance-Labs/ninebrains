import { log } from '@emdash/shared/logger';
import { action, computed, makeObservable, observable, reaction } from 'mobx';
import { getProjectsWireClient } from '@core/features/projects/api/browser/client';
import type {
  ProjectHostAccess,
  ProjectHostAccessState,
} from '@core/features/projects/api/browser/stores/project-context';
import type { ProjectRemovalMode } from '@core/features/projects/api/wire-contract';
import type { Project } from '@core/primitives/projects/api';

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

/**
 * Whether other computers see this project too, which decides who a delete, a rename or a closed
 * terminal is for. The main process knows; this keeps its answer at hand for the screen, and asks
 * again whenever the connection to the host changes or no answer came.
 */
export class ProjectSharingStore {
  private mode: ProjectRemovalMode | undefined;
  private latest: Promise<void> = Promise.resolve();
  private requests = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private readonly stop: () => void;

  constructor(
    private readonly project: Pick<Project, 'id' | 'type'>,
    private readonly host: Pick<ProjectHostAccess, 'state'>
  ) {
    makeObservable<ProjectSharingStore, 'mode' | 'setMode'>(this, {
      mode: observable,
      setMode: action,
      isShared: computed,
      mayBeShared: computed,
      isOffline: computed,
    });
    // Local projects never leave this computer, so they cost nothing.
    this.stop =
      project.type === 'local'
        ? () => {}
        : reaction(
            () => connectionOf(host.state),
            () => {
              this.latest = this.refresh();
            },
            { fireImmediately: true }
          );
  }

  /** Known to be shared; false until the first answer. */
  get isShared(): boolean {
    return this.mode === 'shared' || this.mode === 'unreachable';
  }

  /** Also true while it is unknown. Enough for a warning, never a reason to disable anything. */
  get mayBeShared(): boolean {
    return this.isShared || (this.mode === undefined && this.project.type !== 'local');
  }

  /** Other computers may be changing the project while we cannot. The host refuses our changes. */
  get isOffline(): boolean {
    if (!this.isShared) return false;
    const connection = connectionOf(this.host.state);
    return connection === 'down' || (connection === 'unclear' && this.mode === 'unreachable');
  }

  /** Waits for an answer that is already on its way. */
  async settled(): Promise<this> {
    await this.latest;
    return this;
  }

  dispose(): void {
    this.stop();
    this.requests += 1;
    clearTimeout(this.retry);
  }

  private async refresh(retryMs = FIRST_RETRY_MS): Promise<void> {
    clearTimeout(this.retry);
    this.requests += 1;
    const request = this.requests;
    try {
      const client = await getProjectsWireClient();
      const mode = await client.getProjectRemovalMode({ projectId: this.project.id });
      if (request === this.requests) this.setMode(mode);
    } catch (error) {
      log.warn('ProjectSharingStore: could not tell whether the project is shared', { error });
      if (request !== this.requests) return;
      this.retry = setTimeout(() => {
        this.latest = this.refresh(Math.min(retryMs * 2, MAX_RETRY_MS));
      }, retryMs);
    }
  }

  private setMode(mode: ProjectRemovalMode): void {
    this.mode = mode;
  }
}

/** `unclear`: something is wrong with the project, which says nothing about the connection. */
function connectionOf(state: ProjectHostAccessState): 'up' | 'down' | 'unclear' {
  if (state.kind === 'ready') return 'up';
  return state.situation === 'attaching' || state.situation === 'attention' ? 'unclear' : 'down';
}

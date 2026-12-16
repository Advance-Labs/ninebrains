import { log } from '@emdash/shared/logger';
import { action, computed, makeObservable, observable, reaction } from 'mobx';
import { getProjectsWireClient } from '@core/features/projects/api/browser/client';
import type {
  ProjectHostAccess,
  ProjectHostAccessState,
} from '@core/features/projects/api/browser/stores/project-context';
import type { ProjectRemovalMode } from '@core/features/projects/api/wire-contract';
import type { Project } from '@core/primitives/projects/api';

/**
 * Whether other computers see this project too, which decides who a delete, a rename or a closed
 * terminal is for. The main process knows; this keeps its answer at hand for the screen, and asks
 * again whenever the connection to the host changes.
 */
export class ProjectSharingStore {
  private mode: ProjectRemovalMode | undefined;
  private latest: Promise<void> = Promise.resolve();
  private requests = 0;
  private readonly stop: () => void;

  constructor(
    private readonly project: Pick<Project, 'id' | 'type'>,
    private readonly host: Pick<ProjectHostAccess, 'state'>
  ) {
    makeObservable<ProjectSharingStore, 'mode' | 'setMode'>(this, {
      mode: observable,
      setMode: action,
      isShared: computed,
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

  /** False until the first answer. */
  get isShared(): boolean {
    return this.mode === 'shared' || this.mode === 'unreachable';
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
  }

  private async refresh(): Promise<void> {
    this.requests += 1;
    const request = this.requests;
    try {
      const client = await getProjectsWireClient();
      const mode = await client.getProjectRemovalMode({ projectId: this.project.id });
      if (request === this.requests) this.setMode(mode);
    } catch (error) {
      log.warn('ProjectSharingStore: could not tell whether the project is shared', { error });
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

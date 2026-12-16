import { createController, type Controller } from '@emdash/wire/rpc';
import { catalogContract } from '#runtimes/catalog/api';
import type { CatalogRuntime } from '../runtime';

export function createCatalogController(runtime: CatalogRuntime): Controller {
  return createController(catalogContract, {
    records: runtime.recordsHost,
    importBatch: (input) => runtime.importBatch(input),
    createProject: (input) => runtime.createProject(input),
    updateProject: (input) => runtime.updateProject(input),
    createTask: (input) => runtime.createTask(input),
    updateTask: (input) => runtime.updateTask(input),
    createTerminal: (input) => runtime.createTerminal(input),
    updateTerminal: (input) => runtime.updateTerminal(input),
    linkConversation: (input) => runtime.linkConversation(input),
    remove: (input) => runtime.remove(input),
  });
}

import { runWireComponentWorker } from '@emdash/wire/worker';
import { initWorkerProcessLogging } from '@emdash/wire/worker/node';
import { catalogComponent } from './component';

const logger = initWorkerProcessLogging('catalog-runtime');
void runWireComponentWorker(catalogComponent, { logger });

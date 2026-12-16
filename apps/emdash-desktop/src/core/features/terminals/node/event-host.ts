import { createEventStreamHost } from '@emdash/wire/live';
import { terminalsContract } from '../api';

export const terminalWireEvents = createEventStreamHost(terminalsContract.events);

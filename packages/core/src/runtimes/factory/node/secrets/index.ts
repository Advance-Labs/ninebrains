/** Owner: P-01 (the secret store and App token minter). C0-C's placeholder exports the fake; replace this export. */
import { createFakeSecretStore, createFakeTokenMinter } from '../../api/fakes/ports';

export const createSecrets = () => createFakeSecretStore();
export const createTokenMinter = () => createFakeTokenMinter();

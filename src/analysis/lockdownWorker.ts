// Imported first by the analysis worker, and by nothing else: it disables the worker's own network primitives.
import { lockDownNetwork } from './workerLockdown';

lockDownNetwork(self as unknown as Record<string, unknown>);
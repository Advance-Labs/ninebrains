/** Ninebrains: the Task a factory job works in (never its lane's attended task). Browser-safe. */
export const factoryTaskId = (jobId: string): string => `factory-${jobId}`;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function requirePositiveInt(name: string): number {
  const value = Number(requireEnv(name));
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Environment variable ${name} must be a positive integer`);
  }
  return value;
}

export const config = {
  mongoUrl: requireEnv('MONGO_URL'),
  mongoDb: requireEnv('MONGO_DB'),
  cleaningForce: requireEnv('CLEANING_FORCE') === 'true',
  // Optional: without a key the LLM step is skipped ("omitido") and retried on a later start.
  llmApiKey: process.env.LLM_API_KEY ?? '',
  llmModel: requireEnv('LLM_MODEL'),
  llmMinIntervalMs: requirePositiveInt('LLM_MIN_INTERVAL_MS'),
  llmBatchSize: requirePositiveInt('LLM_BATCH_SIZE'),
  logLevel: process.env.LOG_LEVEL ?? 'info',
};

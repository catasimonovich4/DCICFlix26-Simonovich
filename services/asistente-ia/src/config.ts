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
  port: requirePositiveInt('PORT'),
  mongoUrl: requireEnv('MONGO_URL'),
  mongoDb: requireEnv('MONGO_DB'),
  recommenderUrl: requireEnv('RECOMMENDER_URL'),
  // Optional: without a key /translate serves only what is already cached and answers 503 for the
  // rest, and /chat always answers 503.
  llmApiKey: process.env.LLM_API_KEY ?? '',
  llmModel: requireEnv('LLM_MODEL'),
  llmMinIntervalMs: requirePositiveInt('LLM_MIN_INTERVAL_MS'),
  logLevel: process.env.LOG_LEVEL ?? 'info',
};

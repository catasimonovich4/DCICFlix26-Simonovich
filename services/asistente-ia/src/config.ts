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

function requireOneOf<T extends string>(name: string, values: readonly T[]): T {
  const value = requireEnv(name);
  if (!values.includes(value as T)) {
    throw new Error(`Environment variable ${name} must be one of ${values.join(', ')}`);
  }
  return value as T;
}

export const config = {
  port: requirePositiveInt('PORT'),
  mongoUrl: requireEnv('MONGO_URL'),
  mongoDb: requireEnv('MONGO_DB'),
  recommenderUrl: requireEnv('RECOMMENDER_URL'),
  // Optional: without a key, /translate and /chat use the local fallback if there is one, else
  // /translate serves only what is already cached and /chat answers 503.
  llmApiKey: process.env.LLM_API_KEY ?? '',
  llmModel: requireEnv('LLM_MODEL'),
  llmMinIntervalMs: requirePositiveInt('LLM_MIN_INTERVAL_MS'),
  llmFallback: requireOneOf('LLM_FALLBACK', ['ollama', 'none']),
  ollamaUrl: requireEnv('OLLAMA_URL'),
  ollamaModel: requireEnv('OLLAMA_MODEL'),
  logLevel: process.env.LOG_LEVEL ?? 'info',
};

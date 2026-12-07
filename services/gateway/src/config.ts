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
  rabbitmqUrl: requireEnv('RABBITMQ_URL'),
  recommenderUrl: requireEnv('RECOMMENDER_URL'),
  assistantUrl: requireEnv('ASISTENTE_IA_URL'),
  chatMaxPerMinute: requirePositiveInt('CHAT_MAX_PER_MINUTE'),
  logLevel: process.env.LOG_LEVEL ?? 'info',
};

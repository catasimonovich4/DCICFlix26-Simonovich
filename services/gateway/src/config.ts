function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

export const config = {
  port: Number(requireEnv('PORT')),
  mongoUrl: requireEnv('MONGO_URL'),
  mongoDb: requireEnv('MONGO_DB'),
  rabbitmqUrl: requireEnv('RABBITMQ_URL'),
  recommenderUrl: requireEnv('RECOMMENDER_URL'),
  logLevel: process.env.LOG_LEVEL ?? 'info',
};

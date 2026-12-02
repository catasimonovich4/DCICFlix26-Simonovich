function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

export const config = {
  mongoUrl: requireEnv('MONGO_URL'),
  mongoDb: requireEnv('MONGO_DB'),
  cleaningStubDelayS: Number(requireEnv('CLEANING_STUB_DELAY_S')),
  logLevel: process.env.LOG_LEVEL ?? 'info',
};

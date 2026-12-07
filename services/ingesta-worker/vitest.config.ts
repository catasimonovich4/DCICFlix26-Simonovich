import { defineConfig } from 'vitest/config';

// src/config.ts reads these when it is imported; nothing connects to them in the tests.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    env: {
      MONGO_URL: 'mongodb://unused:27017',
      MONGO_DB: 'test',
      RABBITMQ_URL: 'amqp://unused:5672',
      PREFETCH: '10',
      HEALTH_PORT: '8080',
      LOG_LEVEL: 'silent',
    },
  },
});

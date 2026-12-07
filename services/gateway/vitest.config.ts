import { defineConfig } from 'vitest/config';

// src/config.ts reads these when it is imported; nothing connects to them in the tests.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    env: {
      PORT: '3000',
      MONGO_URL: 'mongodb://unused:27017',
      MONGO_DB: 'test',
      RABBITMQ_URL: 'amqp://unused:5672',
      RECOMMENDER_URL: 'http://unused:8000',
      ASISTENTE_IA_URL: 'http://unused:3100',
      CHAT_MAX_PER_MINUTE: '8',
      LOG_LEVEL: 'silent',
    },
  },
});

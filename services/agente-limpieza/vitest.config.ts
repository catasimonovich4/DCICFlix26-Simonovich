import { defineConfig } from 'vitest/config';

// src/config.ts reads these when it is imported; nothing connects to them in the tests.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    env: {
      MONGO_URL: 'mongodb://unused:27017',
      MONGO_DB: 'test',
      CLEANING_FORCE: 'false',
      LLM_MODEL: 'test-model',
      LLM_MIN_INTERVAL_MS: '1',
      LLM_BATCH_SIZE: '40',
      LOG_LEVEL: 'silent',
    },
  },
});

import { defineConfig } from 'vitest/config';

// src/config.ts reads these when it is imported; nothing connects to them in the tests.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    env: {
      PORT: '3100',
      MONGO_URL: 'mongodb://unused:27017',
      MONGO_DB: 'test',
      RECOMMENDER_URL: 'http://unused:8000',
      LLM_MODEL: 'test-model',
      LLM_MIN_INTERVAL_MS: '1',
      LLM_FALLBACK: 'ollama',
      OLLAMA_URL: 'http://unused:11434',
      OLLAMA_MODEL: 'test-local',
      LOG_LEVEL: 'silent',
    },
  },
});

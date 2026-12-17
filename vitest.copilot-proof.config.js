import config from './vitest.config.js';

export default {
  ...config,
  test: {
    ...config.test,
    globalSetup: ['./scripts/copilot-agent-e2e.mjs'],
    env: { ...config.test.env, POWERTOOLS_LOG_LEVEL: 'INFO' },
  },
};

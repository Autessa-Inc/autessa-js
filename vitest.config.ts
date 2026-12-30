import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const pkg = (name: string) => fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@autessa/core': pkg('core'),
      '@autessa/firewall/signing': fileURLToPath(new URL('./packages/firewall/src/signing.ts', import.meta.url)),
      '@autessa/firewall/testing': fileURLToPath(new URL('./packages/firewall/src/testing.ts', import.meta.url)),
      '@autessa/firewall': pkg('firewall'),
      '@autessa/redact': pkg('redact'),
      '@autessa/rag': pkg('rag'),
      '@autessa/messaging': pkg('messaging'),
      '@autessa/phone': pkg('phone'),
      '@autessa/webinars': pkg('webinars'),
      '@autessa/evals': pkg('evals'),
      '@autessa/approvals': pkg('approvals'),
      '@autessa/cards/playwright': fileURLToPath(new URL('./packages/cards/src/playwright.ts', import.meta.url)),
      '@autessa/cards': pkg('cards'),
      '@autessa/bank': pkg('bank'),
      '@autessa/connectors': pkg('connectors'),
      '@autessa/agents': pkg('agents'),
      '@autessa/synth': pkg('synth'),
      '@autessa/sdk': pkg('sdk'),
      '@autessa/cdk': pkg('cdk'),
    },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    environment: 'node',
  },
});

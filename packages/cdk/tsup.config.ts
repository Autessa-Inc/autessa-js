import { copyFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: ['src/index.ts', 'src/internal.ts'],
    format: ['esm', 'cjs'],
    dts: true,
    clean: false,
    sourcemap: true,
    target: 'node18',
    shims: true,
  },
  {
    // The fake Autessa with no Node APIs: the Java CDK loads this.
    entry: { 'harness-core': 'src/harness/core/index.ts' },
    format: ['iife'],
    globalName: 'AutessaHarness',
    outExtension: () => ({ js: '.js' }),
    target: 'es2020',
    platform: 'neutral',
  },
  {
    // One file with everything in it, for CDKs in other languages that drive the fake through Node.
    entry: { 'harness-runner': 'src/harness/runner.ts' },
    format: ['cjs'],
    outExtension: () => ({ js: '.cjs' }),
    target: 'node18',
    platform: 'node',
    noExternal: [/.*/],
    shims: true,
  },
  {
    entry: ['src/bin.ts'],
    format: ['esm'],
    sourcemap: true,
    target: 'node18',
    shims: true,
    banner: { js: '#!/usr/bin/env node' },
    onSuccess: async () => copyFileSync('kit/app-kit.json', 'dist/app-kit.json'),
  },
]);

import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts', 'src/signing.ts', 'src/signing.browser.ts', 'src/testing.ts'],
  // index loads signing through the package's own entry point, so a browser build can swap it.
  external: ['@autessa/firewall/signing', 'yaml'],
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: true,
  target: 'es2022',
});

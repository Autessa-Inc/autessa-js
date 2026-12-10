// Copies the platform's app kit (what Autessa writes into an app's src/autessa when it publishes) into the CDK, so
// `autessa-cdk dev` can give a local build the same files. Usage (maintainers): node scripts/sync-app-kit.mjs <app kit folder>
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const from = process.argv[2];
if (!from || !statSync(from, { throwIfNoEntry: false })?.isDirectory()) {
  console.error('Usage: node scripts/sync-app-kit.mjs <app kit folder>');
  process.exit(1);
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'packages', 'cdk', 'kit', 'app-kit.json');

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
}

const files = walk(resolve(from)).map((f) => [relative(resolve(from), f).split('\\').join('/'), readFileSync(f, 'utf8').replace(/\r\n/g, '\n')]);
files.sort(([a], [b]) => (a < b ? -1 : 1));
// One file per line, so a kit update reads as a small diff.
writeFileSync(out, `{\n${files.map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(',\n')}\n}\n`);
console.log(`${files.length} files into ${relative(root, out)}`);

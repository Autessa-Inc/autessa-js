// Copies the built local test runner (and the platform's app kit) from packages/cdk/dist into the sibling
// autessa-python and autessa-java repos, which run the same fake Autessa for their CDKs, and records where the
// copies came from: autessa-python gets PROVENANCE.json and THIRD_PARTY_NOTICES.md, autessa-java gets vendored.json
// (each holds this repo's commit and every vendored file's sha256; both repos' tests check the hashes).
// Run after `npm run build -w @autessa/cdk`. Usage: node scripts/vendor-harness.mjs [--check] [--python <repo>] [--java <repo>]
// With --check it writes nothing and exits 1 when a copy differs from the build or a recorded sha256 is wrong.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'packages', 'cdk', 'dist');
const check = process.argv.includes('--check');
const SOURCE = 'https://github.com/Autessa-Inc/autessa-js';
const BUILT_WITH = 'npm run build -w @autessa/cdk';
const COPIED_WITH = 'node scripts/vendor-harness.mjs';
/** Packages bundled inside jiti's own prebuilt dist (not separate modules in the bundle). */
const JITI_EMBEDS = ['acorn', 'mlly', 'pathe', 'destr', 'std-env'];

// The sibling checkouts, or other checkouts of those repos: --python <dir> and --java <dir> (each a repo root).
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : resolve(process.argv[i + 1]);
};
const pythonRoot = arg('--python') ?? join(root, '..', 'autessa-python');
const javaRoot = arg('--java') ?? join(root, '..', 'autessa-java');
const python = join(pythonRoot, 'packages', 'autessa-cdk', 'src', 'autessa', 'cdk', '_harness');
const java = join(javaRoot, 'autessa-cdk', 'src', 'main', 'resources', 'com', 'autessa', 'cdk', 'harness');

/**
 * A vendored file's bytes with LF line ends. Git stores these files with LF, so the copy, its recorded sha256 and both repos'
 * tests all use LF: a Windows checkout (CRLF on disk) gives the same hash as Linux CI.
 */
const lf = (path) => Buffer.from(readFileSync(path, 'utf8').replace(/\r\n/g, '\n'), 'utf8');
const sha256 = (path) => createHash('sha256').update(lf(path)).digest('hex');
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const commit = () => execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

/** npm packages esbuild inlined into the runner, from its `// .../node_modules/<pkg>/...` markers. */
function bundledPackages(runner) {
  const found = new Set();
  for (const m of readFileSync(runner, 'utf8').matchAll(/^\/\/ \S*node_modules\/((?:@[^/\s]+\/)?[^/\s]+)\//gm)) found.add(m[1]);
  return [...found].sort();
}

function licenseText(pkg) {
  for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license']) {
    const f = join(root, 'node_modules', pkg, name);
    if (existsSync(f)) return readFileSync(f, 'utf8').replace(/\r\n?/g, '\n').trim();
  }
  return null;
}

function pythonNotices(runner) {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages;
  const lines = [
    '# Third-party notices',
    '',
    '`harness-runner.cjs` is built from autessa-js (Apache-2.0) and includes the npm packages below.',
    "`app-kit.json` holds Autessa's own app kit files (Apache-2.0).",
    '',
  ];
  for (const pkg of bundledPackages(runner)) {
    const meta = lock[`node_modules/${pkg}`] ?? {};
    lines.push(`## ${pkg} ${meta.version ?? ''}`.trimEnd(), '', `License: ${meta.license ?? 'see below'}`, '');
    if (pkg === 'tsup') lines.push("Only tsup's small CommonJS shim (`assets/cjs_shims.js`) is included.", '');
    if (pkg === 'jiti') {
      lines.push(
        "jiti's prebuilt `dist/jiti.cjs` itself bundles these packages, each under the MIT License: " +
          JITI_EMBEDS.map((n) => `\`${n}\``).join(', ') + '.',
        '',
      );
    }
    const text = licenseText(pkg);
    if (text) lines.push('```', text, '```', '');
  }
  for (const pkg of JITI_EMBEDS) {
    const text = licenseText(pkg);
    if (text) lines.push(`## ${pkg} (inside jiti)`, '', '```', text, '```', '');
  }
  return lines.join('\n');
}

// Each target: its folder, the dist files it vendors, and the provenance files written next to them.
const targets = [
  {
    dir: python,
    files: ['harness-runner.cjs', 'app-kit.json'],
    record: 'PROVENANCE.json',
    provenance: (hashes) => ({
      source: SOURCE,
      commit: commit(),
      built_with: BUILT_WITH,
      copied_with: COPIED_WITH,
      files: Object.fromEntries(Object.entries(hashes).map(([name, sha]) => [name, { sha256: sha }])),
    }),
    extra: () => ({ 'THIRD_PARTY_NOTICES.md': pythonNotices(join(python, 'harness-runner.cjs')) }),
  },
  {
    dir: java,
    files: ['harness-core.js', 'app-kit.json'],
    record: 'vendored.json',
    provenance: (hashes) => ({
      about: `The local runner and the app kit are built in autessa-js and copied here by its scripts/vendor-harness.mjs, which also writes this file. VendoredRunnerTest fails when a file below no longer matches its sha256: re-run ${COPIED_WITH} in autessa-js.`,
      source: SOURCE,
      commit: commit(),
      license: 'Apache-2.0',
      files: Object.fromEntries(
        Object.entries(hashes).map(([name, sha]) => [
          name,
          {
            from: name === 'app-kit.json' ? 'packages/cdk/dist/app-kit.json (copied from packages/cdk/kit/app-kit.json)' : `packages/cdk/dist/${name}`,
            sha256: sha,
          },
        ]),
      ),
    }),
    extra: () => ({}),
  },
];

let stale = 0;
const problem = (message) => {
  stale++;
  console.log(message);
};
for (const t of targets) {
  if (!existsSync(t.dir)) {
    console.log(`skip ${t.dir}: not checked out here`);
    continue;
  }
  const hashes = {};
  for (const file of t.files) {
    const from = join(dist, file);
    if (!existsSync(from)) throw new Error(`Build first: ${from} is missing.`);
    const to = join(t.dir, file);
    hashes[file] = sha256(from);
    if (existsSync(to) && lf(from).equals(lf(to))) continue;
    if (check) problem(`out of date: ${to}`);
    else {
      writeFileSync(to, lf(from));
      console.log(`copied ${to}`);
    }
  }
  const recordPath = join(t.dir, t.record);
  if (check) {
    // The recorded hashes must name exactly the vendored files and match them as they are on disk.
    let recorded = null;
    try {
      recorded = JSON.parse(readFileSync(recordPath, 'utf8'));
    } catch {
      problem(`missing or unreadable: ${recordPath}`);
      continue;
    }
    if (recorded.source !== SOURCE || !/^[0-9a-f]{40}$/.test(recorded.commit ?? '')) problem(`bad source or commit: ${recordPath}`);
    const names = Object.keys(recorded.files ?? {});
    if (names.sort().join() !== [...t.files].sort().join()) problem(`${recordPath} lists ${names.join(', ')}, expected ${t.files.join(', ')}`);
    for (const name of t.files) {
      const onDisk = join(t.dir, name);
      if (existsSync(onDisk) && recorded.files?.[name]?.sha256 !== sha256(onDisk)) problem(`sha256 mismatch for ${onDisk} in ${recordPath}`);
    }
    for (const [name, content] of Object.entries(t.extra())) {
      const p = join(t.dir, name);
      if (!existsSync(p) || readFileSync(p, 'utf8') !== content) problem(`out of date: ${p}`);
    }
    continue;
  }
  const record = json(t.provenance(Object.fromEntries(t.files.map((f) => [f, sha256(join(t.dir, f))]))));
  const writes = { [t.record]: record, ...t.extra() };
  for (const [name, content] of Object.entries(writes)) {
    const p = join(t.dir, name);
    if (existsSync(p) && readFileSync(p, 'utf8') === content) continue;
    writeFileSync(p, content);
    console.log(`wrote ${p}`);
  }
}
if (check && stale) process.exitCode = 1;

/** `test` and `test --before-deploy` for TypeScript projects. */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { loadStages } from '../config';
import { Backend, allPassed, checkManifest, formatChecks, formatReport, runCaseFile, type CheckResult, type FileResult } from './core';
import { loadForHarness, nodeHost, readEnvTest, type HarnessOptions } from './node';
import { setStrictShake } from '../shake';
import { hostWithModels, modelCredentials } from './models';

export interface TestOptions extends HarnessOptions {
  /** Only cases whose name contains this. */
  only?: string;
  /** For `models: autessa` cases: where to find the key. Default `process.env`. */
  env?: Record<string, string | undefined>;
}

export interface TestRun {
  results: FileResult[];
  passed: boolean;
  report: string;
}

const CASE_FILE = /\.test\.(ya?ml|json)$/;

/** `tests/**\/*.test.yaml` (or .yml, .json). */
export function findCaseFiles(projectDir: string): string[] {
  const root = join(projectDir, 'tests');
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (CASE_FILE.test(name)) out.push(p);
    }
  };
  walk(root);
  return out;
}

/** Runs every case file in the project against the fake. No account or network. */
export async function runTests(opts: TestOptions = {}): Promise<TestRun> {
  const projectDir = resolve(opts.projectDir ?? '.');
  const { input } = await loadForHarness({ ...opts, projectDir });
  // Cases run on stubs; one that sets `models: autessa` uses the key from the environment (or the stage's deploy key).
  const creds = modelCredentials({ env: opts.env ?? process.env, projectDir, ...(opts.stage ? { stage: opts.stage } : {}) });
  const backend = new Backend(input, hostWithModels(creds));
  if (backend.problems.length) throw new Error(backend.problems.join(' '));
  const results = findCaseFiles(projectDir).map((file) => {
    const text = readFileSync(file, 'utf8');
    const doc = extname(file) === '.json' ? JSON.parse(text) : parseYaml(text);
    return runCaseFile(backend, doc, relative(projectDir, file).split('\\').join('/'), opts.only);
  });
  return { results, passed: allPassed(results), report: results.length ? formatReport(results) : 'No test files found. Add tests/<name>.test.yaml.' };
}

export interface BeforeDeployOptions extends HarnessOptions {
  maxTools?: number;
}

export interface BeforeDeployResult extends CheckResult {
  report: string;
}

/** Build, then every check that doesn't need a tenant. Nothing leaves this machine. */
export async function beforeDeploy(opts: BeforeDeployOptions = {}): Promise<BeforeDeployResult> {
  const projectDir = resolve(opts.projectDir ?? '.');
  // A tool that can't be shaken would ship whole: refuse it here, as deploy does.
  const wasStrict = setStrictShake(true);
  let loaded: Awaited<ReturnType<typeof loadForHarness>>;
  try {
    loaded = await loadForHarness({ ...opts, projectDir });
  } finally {
    setStrictShake(wasStrict);
  }
  const { input } = loaded;
  const appText: Record<string, string> = {};
  const fileRoot = join(projectDir, '.autessa', 'files');
  for (const a of (input.manifest as { apps?: Array<{ files?: Array<{ path: string; hash: string }> }> }).apps ?? []) {
    for (const f of a.files ?? []) {
      const p = join(fileRoot, f.hash.replace(':', '-'));
      if (existsSync(p) && /\.(html?|js|jsx|ts|tsx|json|css)$/.test(f.path)) appText[f.hash] = readFileSync(p, 'latin1');
    }
  }
  const env = readEnvTest(projectDir);
  const stageName = opts.stage ?? opts.context?.stage;
  const stage = stageName ? loadStages(projectDir).stages.find((s) => s.name === stageName) : undefined;
  const limit = opts.maxTools ?? stage?.limits?.maxTools;
  const r = checkManifest({
    manifest: input.manifest,
    sources: input.sources,
    appText,
    localSecrets: env ? Object.keys(env) : null,
    variables: opts.stage || opts.context ? (input.variables ?? {}) : null,
    ...(limit !== undefined ? { maxTools: limit } : {}),
    parse: (s) => nodeHost.parseScript(s),
  });
  return { ...r, report: formatChecks(r) };
}

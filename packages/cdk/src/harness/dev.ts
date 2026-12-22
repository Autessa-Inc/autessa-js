/**
 * `autessa-cdk dev`: builds a project's apps and serves each on its own port against the fake backend,
 * with sample data from the project's dev seed. Nothing here talks to an account.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { runCommand } from '../build';
import { importConfigFile } from '../config';
import { Backend, DEV_LIBRARY_MARKER, applyDevDoc, devLibrary, defaultActors, handleHttp, withDevBar, type Actor, type BackendInput, type DevState, type ModelMode } from './core';
import { Harness, loadForHarness, type HarnessOptions } from './node';
import { hostWithModels, modelCredentials } from './models';

export const DEV_SEED_FILES = ['autessa.dev.ts', 'autessa.dev.mts', 'autessa.dev.js', 'autessa.dev.mjs', 'autessa.dev.yaml', 'autessa.dev.yml'];

/** What a dev seed returns: who the picker offers. */
export interface DevSeedResult {
  actors?: Actor[];
}

export type DevSeed = (h: Harness) => DevSeedResult | void | Promise<DevSeedResult | void>;

export interface DevOptions extends HarnessOptions {
  /** The first app's port. Each further app takes the next one. Default 5400. */
  port?: number;
  /** Only these apps (logicalIds). Default all. */
  apps?: string[];
  /** Serve what is already built. */
  skipBuild?: boolean;
  log?: (line: string) => void;
  /** Where agents' model turns come from. Default `autessa` when a key is set, else `stub`. */
  models?: ModelMode;
  /** For finding the key: default `process.env`. */
  env?: Record<string, string | undefined>;
}

export interface RunningApp {
  logicalId: string;
  url: string;
  port: number;
  server: Server;
}

export interface DevServer {
  harness: Harness;
  apps: RunningApp[];
  close(): Promise<void>;
}

export interface AppInfo {
  logicalId: string;
  dir: string;
  outDir?: string;
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.map': 'application/json', '.txt': 'text/plain',
};

function npm(args: string[], cwd: string): void {
  runCommand('npm', args, cwd);
}

/** The platform's app kit: next to the built SDK or Python's runner, or in the repo when running from source. */
function loadKit(): Record<string, string> {
  const here = dirname(fileURLToPath(import.meta.url));
  const file = [join(here, 'app-kit.json'), join(here, '..', '..', 'kit', 'app-kit.json')].find((f) => existsSync(f));
  if (!file) throw new Error('The Autessa app kit (app-kit.json) is missing from this install.');
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>;
}

/** A library this tool wrote: it can be replaced. Anything else in `src/autessa` is the app's own, and stays. */
function isDevLibrary(library: string): boolean {
  if (existsSync(join(library, DEV_LIBRARY_MARKER))) return true;
  const index = join(library, 'services', 'index.ts');
  // Earlier versions wrote "// Written by autessa dev".
  return existsSync(index) && /^\/\/ Written by autessa(-cdk)? dev/.test(readFileSync(index, 'utf8'));
}

/** The folder to serve. A source app gets the platform's app kit and a build; a plain one is served as it is. */
function prepareApp(projectDir: string, app: AppInfo, opts: DevOptions): string {
  const dir = resolve(projectDir, app.dir);
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) return app.outDir ? join(dir, app.outDir) : dir;
  const library = join(dir, 'src', 'autessa');
  if (existsSync(join(dir, 'src')) && (!existsSync(library) || isDevLibrary(library))) {
    rmSync(library, { recursive: true, force: true });
    for (const [rel, text] of Object.entries(devLibrary(loadKit()))) {
      const file = join(library, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    writeFileSync(join(library, DEV_LIBRARY_MARKER), '');
    opts.log?.(`  ${app.logicalId}: wrote the app kit to src/autessa for the local build (never uploaded)`);
  }
  const out = join(dir, app.outDir ?? 'dist');
  if (!opts.skipBuild) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
    if (pkg.scripts?.['build']) {
      if (!existsSync(join(dir, 'node_modules'))) {
        opts.log?.(`  ${app.logicalId}: installing dependencies`);
        npm(['install', '--no-audit', '--no-fund'], dir);
      }
      opts.log?.(`  ${app.logicalId}: building`);
      npm(['run', 'build'], dir);
    }
  }
  if (!existsSync(out)) throw new Error(`App ${app.logicalId}: nothing to serve at ${out}. Build it first.`);
  return out;
}

function appsOf(loaded: Awaited<ReturnType<typeof loadForHarness>>['loaded']): AppInfo[] {
  if (loaded.kind === 'code') {
    return loaded.project.resources.filter((r) => r.kind === 'App').map((r) => {
      const p = (r as unknown as { props: { dir: string; outDir?: string } }).props;
      return { logicalId: r.logicalId, dir: p.dir, ...(p.outDir ? { outDir: p.outDir } : {}) };
    });
  }
  // `build` takes apps from resources.customApps (their old place) too.
  const old = (loaded.doc['resources'] as { customApps?: unknown } | undefined)?.customApps;
  const list = [...((loaded.doc['apps'] ?? []) as unknown[]), ...(Array.isArray(old) ? old : [])] as Array<{ logicalId: string; dir?: string; outDir?: string }>;
  return list.filter((a) => a.dir).map((a) => ({ logicalId: a.logicalId, dir: a.dir!, ...(a.outDir ? { outDir: a.outDir } : {}) }));
}

/** Applies the project's dev seed (`autessa.dev.yaml` or `autessa.dev.ts`). Returns who the picker offers. */
export async function applySeed(projectDir: string, h: Harness): Promise<Actor[]> {
  const file = DEV_SEED_FILES.map((f) => join(projectDir, f)).find((p) => existsSync(p));
  const defaults = defaultActors(h.backend);
  if (!file) return defaults;
  if (/\.ya?ml$/.test(file)) return applyDevDoc(h.backend, parseYaml(readFileSync(file, 'utf8')) ?? {});
  const mod = (await importConfigFile(file, projectDir)) as { default?: DevSeed } | DevSeed;
  const seed = (typeof mod === 'function' ? mod : mod.default) as DevSeed | undefined;
  if (typeof seed !== 'function') throw new Error(`${file} must export a function as its default export: (harness) => ({ actors }).`);
  return (await seed(h))?.actors ?? defaults;
}

function serveFile(root: string, urlPath: string): { bytes: Buffer; type: string } | null {
  const rel = normalize(decodeURIComponent(urlPath)).replace(/^[\\/]+/, '');
  const file = resolve(root, rel);
  if (file !== root && !file.startsWith(root + sep)) return null;
  if (!existsSync(file) || !statSync(file).isFile()) return null;
  return { bytes: readFileSync(file), type: TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream' };
}

function serveApp(backend: Backend, state: DevState, root: string, port: number): Promise<Server> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = (req.url ?? '/').split('?')[0]!;
      try {
        const reply = handleHttp(backend, state, req.method ?? 'GET', path, Buffer.concat(chunks).toString('utf8'));
        if (reply) {
          res.writeHead(reply.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(reply.body));
          return;
        }
        const asset = path === '/' ? null : serveFile(root, path);
        if (asset && !path.endsWith('.html')) {
          res.writeHead(200, { 'Content-Type': asset.type });
          res.end(asset.bytes);
          return;
        }
        if (extname(path) && !path.endsWith('.html')) {
          res.writeHead(404);
          res.end();
          return;
        }
        // Client-side routes all land on the app's page.
        const html = readFileSync(join(root, 'index.html'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(withDevBar(html));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: [(e as Error).message] }));
      }
    });
  });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => ok(server));
  });
}

/** Builds and serves the project's apps. The servers run until `close()`. */
export async function startDev(opts: DevOptions = {}): Promise<DevServer> {
  const projectDir = resolve(opts.projectDir ?? '.');
  const { input, loaded } = await loadForHarness({ ...opts, projectDir, lenientStubs: true });
  return serveProject(input, appsOf(loaded), { ...opts, projectDir });
}

/** Serves apps for a project that is already built. */
export async function serveProject(input: BackendInput, apps: AppInfo[], opts: DevOptions & { projectDir: string }): Promise<DevServer> {
  const projectDir = opts.projectDir;
  // Agents answer on Autessa's models when there is a key, else from stubs (said once).
  const hasAgents = ((input.manifest as { resources?: { agents?: unknown[] } }).resources?.agents ?? []).length > 0;
  const creds = modelCredentials({ env: opts.env ?? process.env, projectDir, ...(opts.stage ? { stage: opts.stage } : {}) });
  const models: ModelMode = opts.models ?? input.models ?? (creds ? 'autessa' : 'stub');
  if (hasAgents && models === 'autessa' && creds) opts.log?.(`  agents: on Autessa's models (key from ${creds.source})`);
  if (hasAgents && !creds) opts.log?.("  agents: stubbed replies. Set AUTESSA_API_KEY to run them on Autessa's models.");
  else if (hasAgents && models === 'stub') opts.log?.('  agents: stubbed replies');
  const backend = new Backend({ ...input, lenientStubs: true, models: creds ? models : 'stub' }, hostWithModels(creds));
  const harness = new Harness(backend);
  const actors = await applySeed(projectDir, harness);
  const seeded = backend.store.dump();
  const seededClock = backend.now();
  backend.snapshot();
  const wanted = apps.filter((a) => !opts.apps?.length || opts.apps.includes(a.logicalId));
  if (!wanted.length) throw new Error('This project has no apps to serve.');
  const first = opts.port ?? 5400;
  const running: RunningApp[] = [];
  for (let i = 0; i < wanted.length; i++) {
    const app = wanted[i]!;
    const root = resolve(prepareApp(projectDir, app, opts));
    const appActors = actors.filter((a) => !a.apps || a.apps.includes(app.logicalId));
    const state: DevState = {
      actors: appActors,
      actorId: appActors[0]?.id ?? '',
      reset: () => {
        backend.store.restore(seeded);
        backend.setClock(seededClock);
        backend.clearCalls();
      },
    };
    const port = first + i;
    const server = await serveApp(backend, state, root, port);
    running.push({ logicalId: app.logicalId, url: `http://localhost:${port}/`, port, server });
    opts.log?.(`  ${app.logicalId}: http://localhost:${port}/`);
  }
  return {
    harness,
    apps: running,
    close: () => Promise.all(running.map((a) => new Promise<void>((ok) => a.server.close(() => ok())))).then(() => undefined),
  };
}

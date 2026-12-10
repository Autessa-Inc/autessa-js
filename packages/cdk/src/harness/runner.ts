/**
 * The Node runner other SDKs drive. `session`: JSON lines on stdin and stdout, fully synchronous,
 * so a stub written in the host language can answer while a script is waiting.
 * `dev <file>`: serves apps from a JSON description, until stopped.
 */
import { readFileSync, readSync, writeSync } from 'node:fs';
import { Session, type BackendInput, type HostApi } from './core';
import { hostWithModels, modelCredentials } from './models';
import { serveProject, type AppInfo } from './dev';

const buffer = Buffer.alloc(65536);
let pending = '';

function readLine(): string | null {
  for (;;) {
    const at = pending.indexOf('\n');
    if (at >= 0) {
      const line = pending.slice(0, at);
      pending = pending.slice(at + 1);
      return line;
    }
    let n = 0;
    try {
      n = readSync(0, buffer, 0, buffer.length, null);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EAGAIN') continue;
      if (code === 'EOF') return null;
      throw e;
    }
    if (n === 0) return null;
    pending += buffer.toString('utf8', 0, n);
  }
}

function send(o: unknown): void {
  const bytes = Buffer.from(`${JSON.stringify(o)}\n`, 'utf8');
  for (let at = 0; at < bytes.length;) {
    try {
      at += writeSync(1, bytes, at);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EAGAIN') throw e;
    }
  }
}

function session(): void {
  const first = readLine();
  if (first === null) return;
  // Model turns for agents run with `models: autessa`: the key comes from the environment.
  const host: HostApi = {
    ...hostWithModels(modelCredentials({ env: process.env })),
    callback(id, requestJson) {
      send({ callback: id, request: JSON.parse(requestJson) });
      const line = readLine();
      if (line === null) throw new Error('The host went away.');
      return JSON.stringify(JSON.parse(line).reply ?? null);
    },
  };
  const s = new Session(JSON.parse(first) as BackendInput, host);
  send({ ready: true });
  for (let line = readLine(); line !== null; line = readLine()) {
    const { method, args } = JSON.parse(line) as { method: string; args: unknown[] };
    send(JSON.parse(s.call(method, JSON.stringify(args ?? []))));
  }
}

async function dev(file: string): Promise<void> {
  const spec = JSON.parse(readFileSync(file, 'utf8')) as { input: BackendInput; apps: AppInfo[]; projectDir: string; port?: number; skipBuild?: boolean; only?: string[] };
  const server = await serveProject(spec.input, spec.apps, {
    projectDir: spec.projectDir,
    log: (l) => process.stdout.write(`${l}\n`),
    ...(spec.port !== undefined ? { port: spec.port } : {}),
    ...(spec.skipBuild ? { skipBuild: true } : {}),
    ...(spec.only ? { apps: spec.only } : {}),
  });
  process.stdout.write(`Serving ${server.apps.length} app(s) on a fake Autessa. Press Ctrl+C to stop.\n`);
}

const [command, arg] = process.argv.slice(2);
if (command === 'session') {
  session();
} else if (command === 'dev' && arg) {
  dev(arg).catch((e) => {
    process.stderr.write(`Error: ${(e as Error).message}\n`);
    process.exitCode = 1;
  });
} else {
  process.stderr.write('Usage: harness-runner session | dev <file>\n');
  process.exitCode = 2;
}

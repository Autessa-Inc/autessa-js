/**
 * How local agent runs reach Autessa's models: `POST /clients/agents/model-turn` with a client API key
 * (or the stage's deploy key). The shared core runs the loop; this file only does the HTTP.
 */
import { execFileSync } from 'node:child_process';
import { AutessaClient, AutessaError, DEFAULT_BASE_URL, extraHeadersFromEnv, mergeHeaders } from '@autessa/core';
import { loadStages, resolveTargets } from '../config';
import { MODEL_TURN_PATH, type HostApi, type ModelTurnAnswer, type ModelTurnRequest } from './core';
import { nodeHost } from './node';

export interface ModelCredentials {
  apiKey: string;
  baseUrl: string;
  /** Where the key came from, for messages: `AUTESSA_API_KEY` or the deploy key's variable. Never the key. */
  source: string;
  /** The extra headers in `AUTESSA_EXTRA_HEADERS`. Never shown either. */
  headers?: Record<string, string>;
}

export interface CredentialOptions {
  env?: Record<string, string | undefined>;
  projectDir?: string;
  /** Use this stage's deploy key when there is no AUTESSA_API_KEY. */
  stage?: string;
  baseUrl?: string;
}

/** `AUTESSA_API_KEY`, else the stage's deploy key (its `deployKeyEnv`, then AUTESSA_DEPLOY_KEY). Null when there is none. */
export function modelCredentials(opts: CredentialOptions = {}): ModelCredentials | null {
  const env = opts.env ?? process.env;
  const baseUrl = (opts.baseUrl ?? env['AUTESSA_BASE_URL'] ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const headers = extraHeadersFromEnv(env);
  const found = (apiKey: string, source: string): ModelCredentials => ({ apiKey, baseUrl, source, ...(Object.keys(headers).length ? { headers } : {}) });
  if (env['AUTESSA_API_KEY']) return found(env['AUTESSA_API_KEY'], 'AUTESSA_API_KEY');
  let stageVar: string | undefined;
  if (opts.stage && opts.projectDir) {
    stageVar = resolveTargets(loadStages(opts.projectDir), { stage: opts.stage })[0]?.deployKeyEnv;
  }
  if (stageVar && env[stageVar]) return found(env[stageVar]!, stageVar);
  if (env['AUTESSA_DEPLOY_KEY']) return found(env['AUTESSA_DEPLOY_KEY'], 'AUTESSA_DEPLOY_KEY');
  return null;
}

/** The plain-language reason a run on Autessa's models can't start. */
export { NO_MODEL_ACCESS as NO_MODEL_CREDENTIALS } from './core';

function answerOf(e: unknown): ModelTurnAnswer {
  if (e instanceof AutessaError) return { status: e.status, body: { error: { code: e.code, message: e.message } } };
  return { status: 0, body: { error: { message: (e as Error)?.message ?? String(e) } } };
}

/** One model turn, async (chat, dev hosts that can wait). */
export function asyncModelTurn(creds: ModelCredentials, options: { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}): (request: ModelTurnRequest) => Promise<ModelTurnAnswer> {
  const client = new AutessaClient({
    apiKey: creds.apiKey,
    baseUrl: creds.baseUrl,
    feature: 'local-agent',
    ...(creds.headers ? { headers: creds.headers } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
  });
  return async (request) => {
    try {
      return { status: 200, body: await client.post<unknown>(MODEL_TURN_PATH, request) };
    } catch (e) {
      return answerOf(e);
    }
  };
}

// Runs in a child Node process so a synchronous host (test cases, the Python runner, dev's request
// handler) can wait for the answer. The key and extra headers arrive on stdin, never on the command line.
const SYNC_SCRIPT = `
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c)).on('end', async () => {
  const { url, key, body, headers } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const out = (o) => process.stdout.write(JSON.stringify(o));
  try {
    const r = await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Authorization: key, 'Idempotency-Key': require('crypto').randomUUID() }, body: JSON.stringify(body) });
    const text = await r.text();
    let parsed = text;
    try { parsed = text ? JSON.parse(text) : {}; } catch {}
    out({ status: r.status, body: parsed });
  } catch (e) {
    out({ status: 0, body: { error: { message: String((e && e.message) || e) } } });
  }
});
`;

/** One model turn, synchronous. Each call starts a short-lived Node process. */
export function syncModelTurn(creds: ModelCredentials, timeoutMs = 120_000): (request: ModelTurnRequest) => ModelTurnAnswer {
  const userAgent = new AutessaClient({ apiKey: creds.apiKey, feature: 'local-agent' }).userAgent;
  const headers = mergeHeaders({ 'User-Agent': userAgent }, creds.headers ?? {});
  return (request) => {
    try {
      const out = execFileSync(process.execPath, ['-e', SYNC_SCRIPT], {
        input: JSON.stringify({ url: `${creds.baseUrl}${MODEL_TURN_PATH}`, key: creds.apiKey, body: request, headers }),
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      });
      return JSON.parse(out.toString('utf8')) as ModelTurnAnswer;
    } catch (e) {
      return answerOf(e);
    }
  };
}

/** The Node host, plus synchronous model turns when there are credentials. */
export function hostWithModels(creds: ModelCredentials | null): HostApi {
  if (!creds) return nodeHost;
  const turn = syncModelTurn(creds);
  return { ...nodeHost, modelTurn: (json) => JSON.stringify(turn(JSON.parse(json) as ModelTurnRequest)) };
}

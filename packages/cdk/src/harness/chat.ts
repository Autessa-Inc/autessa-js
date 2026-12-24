/**
 * `chat <Agent>`: talk to a project's agent. Locally, Autessa answers each turn the way it answers the deployed
 * agent and the tools run here (or stubs answer). With a stage, the tenant's local-harness-agent answers with this
 * agent's settings, and its tools run in Autessa.
 */
import { resolve } from 'node:path';
import { AutessaClient, AutessaError, DEFAULT_BASE_URL, extraHeadersFromEnv, mergeHeaders } from '@autessa/core';
import { Backend, type AgentStep, type AgentToolRun, type AppUser, type AsSpec, type ModelMode, type ModelTurnAnswer, type ModelTurnRequest } from './core';
import { deployKeyFor, loadStages, resolveTargets, TENANT_HEADER } from '../config';
import { applySeed } from './dev';
import { asyncModelTurn, modelCredentials, NO_MODEL_CREDENTIALS, type ModelCredentials } from './models';
import { Harness, loadForHarness, nodeHost, type HarnessOptions } from './node';

export interface ChatOptions extends HarnessOptions {
  /** The agent's logicalId. */
  agent: string;
  /** `autessa` (default) uses Autessa's models; `stub` answers from stubs and the dev seed. */
  models?: ModelMode;
  env?: Record<string, string | undefined>;
  baseUrl?: string;
  /** Who the agent's tools run as. Default the table owner. */
  as?: string | AsSpec | null;
  /** The signed-in app user the agent sees (`--as-user`). */
  appUser?: AppUser;
  /** Replaces the model-turn call (tests). */
  modelTurn?: (request: ModelTurnRequest) => Promise<ModelTurnAnswer>;
  /** For the model-turn client (tests, proxies). */
  fetch?: typeof fetch;
}

export interface ChatSession {
  harness: Harness;
  agent: string;
  models: ModelMode;
  /** Where the key came from, when running on Autessa's models. */
  credentialSource: string | null;
  /** Sends a message. `onToolCall` hears each tool call as it runs. Returns the finished turn with every tool call. */
  send(message: string, onToolCall?: (run: AgentToolRun) => void): Promise<AgentStep>;
}

/** Thrown when chat can't start: no key for Autessa's models, or no such agent. */
export class ChatSetupError extends Error {}

export async function openChat(opts: ChatOptions): Promise<ChatSession> {
  const projectDir = resolve(opts.projectDir ?? '.');
  const models = opts.models ?? 'autessa';
  const { input } = await loadForHarness({ ...opts, projectDir, lenientStubs: models === 'stub' });
  const backend = new Backend(input, nodeHost);
  if (backend.problems.length) throw new ChatSetupError(backend.problems.join(' '));
  const harness = new Harness(backend);
  try {
    backend.agent(opts.agent);
  } catch (e) {
    throw new ChatSetupError((e as Error).message);
  }
  // The dev seed's sample rows and stubs apply here too.
  await applySeed(projectDir, harness);
  let creds: ModelCredentials | null = null;
  let turn = opts.modelTurn;
  if (models === 'autessa' && !turn) {
    creds = modelCredentials({ env: opts.env ?? process.env, projectDir, ...(opts.stage ? { stage: opts.stage } : {}), ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}) });
    if (!creds) throw new ChatSetupError(NO_MODEL_CREDENTIALS);
    turn = asyncModelTurn(creds, opts.fetch ? { fetch: opts.fetch } : {});
  }
  let conversationId: string | undefined;
  return {
    harness,
    agent: opts.agent,
    models,
    credentialSource: creds?.source ?? null,
    async send(message, onToolCall) {
      let s = backend.agentStart(opts.agent, message, {
        models,
        ...(conversationId ? { conversationId } : {}),
        ...(opts.as !== undefined ? { as: opts.as } : {}),
        ...(opts.appUser ? { appUser: opts.appUser } : {}),
      });
      conversationId = s.conversationId;
      const ran = [...s.toolCalls];
      s.toolCalls.forEach((r) => onToolCall?.(r));
      while (!s.done) {
        s = backend.agentStep(s.conversationId, await turn!(s.modelTurn!));
        s.toolCalls.forEach((r) => onToolCall?.(r));
        ran.push(...s.toolCalls);
      }
      return { ...s, toolCalls: ran };
    },
  };
}

/** How the CLI shows one tool call. */
export function formatToolCall(r: AgentToolRun): string {
  const args = JSON.stringify(r.arguments);
  const result = r.ok ? r.result ?? '' : `error: ${r.error}`;
  const short = (t: string): string => (t.length > 200 ? `${t.slice(0, 197)}...` : t);
  return `  > ${r.tool ?? r.name} ${short(args)}\n    ${r.ok ? '=' : '!'} ${short(result)}`;
}

export interface DeployedChatOptions {
  /** The agent's logicalId (or name). */
  agent: string;
  /** The stage whose tenant runs the agent. */
  stage: string;
  projectDir?: string;
  env?: Record<string, string | undefined>;
  baseUrl?: string;
  /** For the client (tests, proxies). */
  fetch?: typeof fetch;
}

/** One turn with the deployed agent: the same fields local chat prints. */
export interface DeployedTurn {
  reply: string | null;
  blocked: boolean;
  error: string | null;
  /** The tool calls the response reports (they ran in Autessa). */
  toolCalls: AgentToolRun[];
}

export interface DeployedChatSession {
  agent: string;
  stage: string;
  /** Where the deploy key came from (the variable's name, never the key). */
  credentialSource: string;
  send(message: string): Promise<DeployedTurn>;
  /** Ends the conversation, if one started. */
  close(): Promise<void>;
}

/** The tenant's agent `chat --stage` sets up and talks to. */
export const HARNESS_AGENT_NAME = 'local-harness-agent';
const HARNESS_AGENT_PATH = '/clients/deploy/harness-agent';

/** What `chat --stage` says when the deploy key may not chat. */
export const NO_HARNESS_SCOPE = (stage: string): string =>
  `The ${stage} deploy key can't chat with agents. A company admin can give it the "Chat with agents from your machine" permission in Autessa, then try again.`;

function deployedError(e: unknown, stage: string): string {
  if (e instanceof AutessaError) {
    if (e.status === 401) return `Autessa refused the ${stage} deploy key (401). Check the key, then try again.`;
    if (e.status === 403 && /HARNESS_CHAT|scope/i.test(e.message)) return NO_HARNESS_SCOPE(stage);
    return e.message;
  }
  return (e as Error)?.message ?? String(e);
}

/** Tool calls, when the response reports them: `toolCalls: [{name, arguments, result | error}]`. */
function reportedToolCalls(raw: Record<string, unknown>): AgentToolRun[] {
  const list = raw['toolCalls'];
  if (!Array.isArray(list)) return [];
  return list.map((t: any, i: number) => {
    const ok = t?.error === undefined || t?.error === null;
    const result = t?.result === undefined || t?.result === null ? null : typeof t.result === 'string' ? t.result : JSON.stringify(t.result);
    return { id: String(t?.id ?? `call-${i + 1}`), name: String(t?.name ?? ''), tool: null, arguments: t?.arguments ?? {}, ok, result, error: ok ? null : String(t.error?.message ?? t.error) };
  });
}

/** The reply's text: every TEXT part, joined. */
function replyText(raw: Record<string, unknown>): string {
  const output = Array.isArray(raw['output']) ? (raw['output'] as Array<Record<string, unknown>>) : [];
  return output.filter((o) => (o['outputType'] ?? 'TEXT') === 'TEXT' && typeof o['content'] === 'string').map((o) => o['content'] as string).join('');
}

/**
 * `chat <Agent> --stage <name>`: with the stage's deploy key, sets up the tenant's `local-harness-agent` with this
 * agent's settings (it is created the first time), then talks to it. Its tools, table and MCP server are the ones
 * deployed to the stage, and they run in Autessa. Nothing is deployed: deploy history and rollback don't change.
 */
export async function openDeployedChat(opts: DeployedChatOptions): Promise<DeployedChatSession> {
  const projectDir = resolve(opts.projectDir ?? '.');
  const env = opts.env ?? process.env;
  const stages = loadStages(projectDir);
  const target = resolveTargets(stages, { stage: opts.stage })[0];
  if (!target) throw new ChatSetupError(`No stage "${opts.stage}" in autessa.stages.yaml.`);
  let apiKey: string;
  try {
    apiKey = deployKeyFor(target, env, undefined, { stages });
  } catch (e) {
    throw new ChatSetupError((e as Error).message);
  }
  const credentialSource = target.deployKeyEnv && env[target.deployKeyEnv] ? target.deployKeyEnv : 'AUTESSA_DEPLOY_KEY';

  // The agent's entry exactly as the deploy sends it, with the stage's variable values and firewall setting.
  const { input } = await loadForHarness({ projectDir, stage: opts.stage, lenientStubs: true });
  const backend = new Backend(input, nodeHost);
  let logicalId: string;
  try {
    logicalId = backend.agent(opts.agent).logicalId;
  } catch (e) {
    throw new ChatSetupError((e as Error).message);
  }
  const manifest = input.manifest as Record<string, any>;
  const entry = ((manifest['resources']?.['agents'] ?? []) as Array<Record<string, unknown>>).find((a) => a['logicalId'] === logicalId);
  if (!entry) throw new ChatSetupError(`No agent "${opts.agent}" in this project.`);
  const firewall = ((manifest['firewallPolicies'] ?? []) as Array<Record<string, unknown>>).find((f) => f['agent'] === logicalId)?.['setting'];

  const baseUrl = (opts.baseUrl ?? env['AUTESSA_BASE_URL'] ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const client = new AutessaClient({
    apiKey,
    baseUrl,
    feature: 'cdk-chat',
    headers: mergeHeaders(extraHeadersFromEnv(env), target.tenant ? { [TENANT_HEADER]: target.tenant } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  try {
    await client.put(HARNESS_AGENT_PATH, {
      stage: target.stage,
      agent: entry,
      variables: backend.variableValues(),
      ...(firewall !== undefined ? { firewall } : {}),
    });
  } catch (e) {
    throw new ChatSetupError(deployedError(e, opts.stage));
  }

  let conversationId: string | undefined;
  return {
    agent: opts.agent,
    stage: opts.stage,
    credentialSource,
    async send(message) {
      try {
        const raw = await client.post<Record<string, unknown>>(`${HARNESS_AGENT_PATH}/messages`, { message, ...(conversationId ? { conversationId } : {}) });
        if (typeof raw['conversationId'] === 'string') conversationId = raw['conversationId'];
        const errors = raw['errors'];
        if (Array.isArray(errors) && errors.length) return { reply: null, blocked: false, error: errors.map(String).join('; '), toolCalls: [] };
        const blocked = raw['blocked'] === true;
        const safe = typeof raw['safeReply'] === 'string' ? (raw['safeReply'] as string) : null;
        const reply = replyText(raw);
        return { reply: blocked ? safe ?? reply : reply, blocked, error: null, toolCalls: reportedToolCalls(raw) };
      } catch (e) {
        return { reply: null, blocked: false, error: deployedError(e, opts.stage), toolCalls: [] };
      }
    },
    async close() {
      if (!conversationId) return;
      const id = conversationId;
      conversationId = undefined;
      try {
        await client.post(`${HARNESS_AGENT_PATH}/close`, { conversationId: id });
      } catch {
        // The conversation ends on its own.
      }
    },
  };
}

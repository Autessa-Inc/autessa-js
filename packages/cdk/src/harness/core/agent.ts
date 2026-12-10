/**
 * Local agent runs: the agent's model turns come from stubs or from Autessa's models, and its tool
 * calls run here, against the project's tools. No Node APIs: a host does the HTTP.
 *
 * Two ways to drive it:
 * - step by step (any host, async or not): `start` returns a step; while it isn't `done`, POST its
 *   `modelTurn` to `MODEL_TURN_PATH` and pass `{status, body}` to `step`;
 * - in one call (`chat`), when the host supplies a synchronous `modelTurn`.
 */
import type { AsSpec, Backend } from './backend';
import type { Json } from './db';

export type ModelMode = 'stub' | 'autessa';

export const MODEL_TURN_PATH = '/clients/agents/model-turn';
/** What a run on Autessa's models says when the host has no way to send model turns (no key). */
export const NO_MODEL_ACCESS =
  "Running on Autessa's models needs a key: set AUTESSA_API_KEY to a developer key made by a company admin (the free key from https://builder.autessa.com/get-api-key, if you signed up yourself) or an API key with \"Run agents locally\", or use the stage's deploy key with \"Run agents locally\". Use --stub to run with stubbed replies.";
/** What a local run says when the agent needs the tenant (`422 NEEDS_DEPLOYED_AGENT`). `<name>` is the first stage, when there is one. */
export function needsDeployedAgent(stage?: string | null): string {
  return `This agent uses features that run only in Autessa. Run it with --stage ${stage || '<name>'} to chat with it in that stage's tenant.`;
}
/** The platform's default for an agent's `maxIterations`. */
export const DEFAULT_MAX_ITERATIONS = 30;

export interface ModelToolCall {
  id: string;
  name: string;
  arguments: Json;
}

export interface ModelMessage {
  role: 'user' | 'assistant' | 'tool';
  content: string | null;
  toolCalls?: ModelToolCall[];
  toolCallId?: string;
}

export interface ModelToolSpec {
  name: string;
  description: string;
  inputSchema: Json;
}

/** The signed-in app user an agent sees, for agents that read it. */
export interface AppUser {
  id?: string;
  email?: string;
}

/**
 * The body of one `POST /clients/agents/model-turn`. Autessa builds the turn the way it builds one for the
 * deployed agent; only the tool calls run here.
 */
export interface ModelTurnRequest {
  /** The agent's settings, exactly as the project's manifest has them. */
  agent: Json;
  messages: ModelMessage[];
  tools: ModelToolSpec[];
  /** The stage's variable values (each declared default, then the stage's own). */
  variables: Record<string, unknown>;
  appUser?: AppUser;
}

/** What the host got back: the HTTP status (0 when there was no response) and the parsed body. */
export interface ModelTurnAnswer {
  status: number;
  body: Json;
}

/** One tool call the agent made, run by the local runner. */
export interface AgentToolRun {
  id: string;
  /** The name the model used. */
  name: string;
  /** The project tool it ran, or null when no tool has that name. */
  tool: string | null;
  arguments: Json;
  ok: boolean;
  result: string | null;
  error: string | null;
}

export interface AgentStep {
  conversationId: string;
  agent: string;
  done: boolean;
  /** When not done: POST this to MODEL_TURN_PATH and pass the answer to `step`. */
  modelTurn: ModelTurnRequest | null;
  reply: string | null;
  /** The firewall blocked the turn; `reply` is the policy's safe reply. */
  blocked: boolean;
  /** `end_turn`, `blocked`, `max_iterations`, `error`, or the model's own stop reason. */
  stopReason: string | null;
  error: string | null;
  errorCategory: string | null;
  /** The tool calls run since the last step. */
  toolCalls: AgentToolRun[];
  /** Model turns for the current message so far. */
  turns: number;
  /** Logs from the tools run since the last step. */
  logs: string[];
}

export interface AgentStartOptions {
  /** `stub` (default) answers model turns from `agents` stubs; `autessa` asks Autessa's models. */
  models?: ModelMode;
  /** Continue this conversation, or start one with this id. */
  conversationId?: string;
  /** Who the agent's tools run as. */
  as?: string | AsSpec | null;
  /** Default: the agent's `maxIterations`, then 30. */
  maxIterations?: number;
  /** The signed-in app user the agent sees. */
  appUser?: AppUser | null;
}

export interface AgentInfo {
  logicalId: string;
  name: string;
  instructions: string;
  model: string;
  maxIterations: number;
  tools: ModelToolSpec[];
}

interface Conversation {
  id: string;
  agent: string;
  mode: ModelMode;
  messages: ModelMessage[];
  turns: number;
  maxIterations: number;
  as: string | AsSpec | null | undefined;
  appUser?: AppUser | null;
}

const MODEL_NAMES: Record<string, string> = { SMALL_INSTRUCTION_FOLLOWING: 'small', BIG_INSTRUCTION_FOLLOWING: 'large' };
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

function errorText(body: Json): string {
  if (!body || typeof body !== 'object') return typeof body === 'string' && body ? body : '';
  const e = body.error;
  if (e && typeof e === 'object' && e.message) return String(e.message);
  if (typeof e === 'string') return e;
  if (body.errorMessage) return String(body.errorMessage);
  if (Array.isArray(body.errors) && body.errors.length) return body.errors.map(String).join('; ');
  return typeof body.message === 'string' ? body.message : '';
}

function errorCode(body: Json): string {
  if (!body || typeof body !== 'object') return '';
  const e = body.error;
  return String((e && typeof e === 'object' ? e.code : undefined) ?? body.code ?? body.errorCode ?? '');
}

/** Why a model turn failed, in words a developer can act on. Null when it didn't. `stage` names the stage to suggest. */
export function modelTurnFailure(a: ModelTurnAnswer, stage?: string | null): { error: string; category: string } | null {
  const s = a.status;
  if (s >= 200 && s < 300) return null;
  if (errorCode(a.body).toUpperCase() === 'NEEDS_DEPLOYED_AGENT') return { error: needsDeployedAgent(stage), category: 'NEEDS_DEPLOYED_AGENT' };
  const detail = errorText(a.body);
  if (s === 0) return { error: `Could not reach Autessa${detail ? `: ${detail}` : '.'}`, category: 'CONNECTION_ERROR' };
  if (s === 401) return { error: 'Autessa refused the key (401). Set AUTESSA_API_KEY to a developer key made by a company admin or an API key with "Run agents locally" (Settings > API keys), or use --stub.', category: 'AUTH_ERROR' };
  if (s === 403) return { error: "This key can't run model turns (403). Use a developer key made by a company admin, or ask a company admin to give this key \"Run agents locally\" in Settings (deploy keys too).", category: 'PERMISSION_ERROR' };
  if (s === 402) return { error: 'This account is out of credit. Add credit to the account, then try again.', category: 'BUDGET_EXCEEDED' };
  if (s === 429) return { error: `Too many model turns for this key (429)${detail ? `: ${detail}` : ''}. Wait a moment, then try again.`, category: 'RATE_LIMITED' };
  return { error: `The model turn failed (${s})${detail ? `: ${detail}` : '.'}`, category: 'MODEL_TURN_FAILED' };
}

/** A model message from a stub reply or the endpoint's `message`. */
interface TurnReply {
  content: string | null;
  toolCalls: ModelToolCall[];
  stopReason: string | null;
  blocked: boolean;
  safeReply: string | null;
  error: string | null;
  errorCategory: string | null;
}

export class AgentRunner {
  private conversations = new Map<string, Conversation>();
  private seq = 0;

  constructor(private readonly backend: Backend) {}

  reset(): void {
    this.conversations.clear();
    this.seq = 0;
  }

  /** What the agent sends with each model turn. */
  info(agentName: string): AgentInfo {
    const a = this.backend.agent(agentName);
    const s: Json = a.settings ?? {};
    const raw = s.model ?? s.customModel?.modelId;
    const model = raw === undefined || raw === null ? 'small' : MODEL_NAMES[String(raw)] ?? String(raw);
    const max = Number(s.maxIterations);
    return {
      logicalId: a.logicalId,
      name: a.name,
      instructions: String(s.agentInstructions ?? s.instructions ?? ''),
      model,
      maxIterations: Number.isInteger(max) && max > 0 ? max : DEFAULT_MAX_ITERATIONS,
      tools: a.toolRefs.map((ref) => {
        const t = this.backend.tool(ref);
        return { name: TOOL_NAME.test(t.name) ? t.name : t.logicalId, description: t.description, inputSchema: t.inputSchema };
      }),
    };
  }

  /** Sends a user message. In `stub` mode the whole turn runs now; in `autessa` mode the step asks for a model turn. */
  start(agentName: string, message: string, opts: AgentStartOptions = {}): AgentStep {
    const info = this.info(agentName);
    const mode = opts.models ?? 'stub';
    if (mode !== 'stub' && mode !== 'autessa') throw new Error(`models must be "stub" or "autessa", not "${String(mode)}".`);
    let c = opts.conversationId ? this.conversations.get(opts.conversationId) : undefined;
    if (c && c.agent !== info.logicalId) throw new Error(`Conversation ${c.id} belongs to agent ${c.agent}.`);
    if (!c) {
      c = {
        id: opts.conversationId ?? `local-conv-${++this.seq}`,
        agent: info.logicalId,
        mode,
        messages: [],
        turns: 0,
        maxIterations: info.maxIterations,
        as: opts.as,
      };
      this.conversations.set(c.id, c);
    }
    c.mode = mode;
    c.turns = 0;
    if (opts.maxIterations !== undefined) c.maxIterations = opts.maxIterations;
    if (opts.as !== undefined) c.as = opts.as;
    if (opts.appUser !== undefined) c.appUser = opts.appUser;
    c.messages.push({ role: 'user', content: message });
    return this.advance(c, [], []);
  }

  /** Passes the answer to the step's `modelTurn` and runs what it asks for. */
  step(conversationId: string, answer: ModelTurnAnswer): AgentStep {
    const c = this.conversations.get(conversationId);
    if (!c) throw new Error(`No conversation ${conversationId}.`);
    const failed = modelTurnFailure(answer, this.backend.firstStage());
    if (failed) return this.finish(c, { content: null, toolCalls: [], stopReason: 'error', blocked: false, safeReply: null, error: failed.error, errorCategory: failed.category }, [], []);
    return this.handle(c, this.fromEndpoint(answer.body ?? {}), [], []);
  }

  /** Runs a whole turn in one call. `autessa` mode needs `modelTurn` (or the host's). */
  chat(agentName: string, message: string, opts: AgentStartOptions = {}, modelTurn?: (request: ModelTurnRequest) => ModelTurnAnswer): AgentStep {
    const call = modelTurn ?? this.backend.hostModelTurn();
    let s = this.start(agentName, message, opts);
    const ran = [...s.toolCalls];
    const logs = [...s.logs];
    while (!s.done) {
      if (!call) {
        const c = this.conversations.get(s.conversationId)!;
        return this.finish(c, { content: null, toolCalls: [], stopReason: 'error', blocked: false, safeReply: null, error: NO_MODEL_ACCESS, errorCategory: 'NO_CREDENTIALS' }, ran, logs);
      }
      s = this.step(s.conversationId, call(s.modelTurn!));
      ran.push(...s.toolCalls);
      logs.push(...s.logs);
    }
    return { ...s, toolCalls: ran, logs };
  }

  /** The conversation so far. */
  messages(conversationId: string): ModelMessage[] {
    return JSON.parse(JSON.stringify(this.conversations.get(conversationId)?.messages ?? [])) as ModelMessage[];
  }

  private request(c: Conversation): ModelTurnRequest {
    const info = this.info(c.agent);
    const appUser = c.appUser ? { ...(c.appUser.id ? { id: String(c.appUser.id) } : {}), ...(c.appUser.email ? { email: String(c.appUser.email) } : {}) } : null;
    return {
      agent: JSON.parse(JSON.stringify(this.backend.agent(c.agent).settings ?? {})) as Json,
      messages: JSON.parse(JSON.stringify(c.messages)) as ModelMessage[],
      tools: info.tools,
      variables: this.backend.variableValues(),
      ...(appUser && Object.keys(appUser).length ? { appUser } : {}),
    };
  }

  private advance(c: Conversation, ran: AgentToolRun[], logs: string[]): AgentStep {
    if (c.mode === 'autessa') {
      this.backend.recordCall('model', { agent: c.agent, turn: c.turns + 1, mode: 'autessa' });
      return this.pending(c, ran, logs);
    }
    return this.handle(c, this.fromStub(c), ran, logs);
  }

  private pending(c: Conversation, ran: AgentToolRun[], logs: string[]): AgentStep {
    return { conversationId: c.id, agent: c.agent, done: false, modelTurn: this.request(c), reply: null, blocked: false, stopReason: null, error: null, errorCategory: null, toolCalls: ran, turns: c.turns, logs };
  }

  private finish(c: Conversation, r: TurnReply, ran: AgentToolRun[], logs: string[]): AgentStep {
    return {
      conversationId: c.id,
      agent: c.agent,
      done: true,
      modelTurn: null,
      reply: r.blocked ? r.safeReply ?? r.content : r.content,
      blocked: r.blocked,
      stopReason: r.stopReason,
      error: r.error,
      errorCategory: r.errorCategory,
      toolCalls: ran,
      turns: c.turns,
      logs,
    };
  }

  /** One model reply: finish, or run its tool calls and ask again. */
  private handle(c: Conversation, r: TurnReply, ran: AgentToolRun[], logs: string[]): AgentStep {
    for (;;) {
      c.turns++;
      if (r.error) return this.finish(c, { ...r, stopReason: 'error' }, ran, logs);
      if (r.blocked) {
        c.messages.push({ role: 'assistant', content: r.safeReply ?? r.content });
        return this.finish(c, { ...r, stopReason: 'blocked' }, ran, logs);
      }
      if (!r.toolCalls.length) {
        c.messages.push({ role: 'assistant', content: r.content });
        return this.finish(c, { ...r, stopReason: r.stopReason ?? 'end_turn' }, ran, logs);
      }
      c.messages.push({ role: 'assistant', content: r.content, toolCalls: r.toolCalls });
      for (const call of r.toolCalls) {
        const run = this.runTool(c, call, logs);
        ran.push(run);
        c.messages.push({ role: 'tool', content: run.ok ? run.result ?? '' : `Error: ${run.error}`, toolCallId: call.id });
      }
      if (c.turns >= c.maxIterations) return this.finish(c, { ...r, stopReason: 'max_iterations' }, ran, logs);
      if (c.mode === 'autessa') {
        this.backend.recordCall('model', { agent: c.agent, turn: c.turns + 1, mode: 'autessa' });
        return this.pending(c, ran, logs);
      }
      r = this.fromStub(c);
    }
  }

  private runTool(c: Conversation, call: ModelToolCall, logs: string[]): AgentToolRun {
    const info = this.info(c.agent);
    const agent = this.backend.agent(c.agent);
    const ref = agent.toolRefs.find((t) => {
      const tool = this.backend.tool(t);
      return tool.name === call.name || tool.logicalId === call.name;
    });
    let args: Json = call.arguments;
    if (typeof args === 'string') {
      try {
        args = args.trim() ? JSON.parse(args) : {};
      } catch {
        args = {};
      }
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};
    if (!ref) {
      const error = `The agent has no tool named "${call.name}". Its tools: ${info.tools.map((t) => t.name).join(', ') || 'none'}.`;
      this.backend.recordCall('tool', { tool: null, name: call.name, inputs: args, agent: c.agent });
      return { id: call.id, name: call.name, tool: null, arguments: args, ok: false, result: null, error };
    }
    this.backend.recordCall('tool', { tool: ref, inputs: JSON.parse(JSON.stringify(args)), agent: c.agent });
    const r = this.backend.run(ref, args, { ...(c.as !== undefined ? { as: c.as } : {}), environment: { AUTESSA_AGENT_NAME: agent.name } });
    logs.push(...r.logs);
    return { id: call.id, name: call.name, tool: ref, arguments: args, ok: r.ok, result: r.response, error: r.error };
  }

  private toolCallsOf(list: Json): ModelToolCall[] {
    if (!Array.isArray(list)) return [];
    return list.map((t: Json) => ({ id: String(t?.id ?? `call-${++this.seq}`), name: String(t?.name ?? ''), arguments: t?.arguments ?? t?.input ?? {} }));
  }

  private fromEndpoint(body: Json): TurnReply {
    const m: Json = body.message ?? {};
    const content = typeof m.content === 'string' ? m.content : null;
    if (body.blocked) {
      return { content, toolCalls: [], stopReason: 'blocked', blocked: true, safeReply: typeof body.safeReply === 'string' ? body.safeReply : null, error: null, errorCategory: null };
    }
    return { content, toolCalls: this.toolCallsOf(m.toolCalls), stopReason: body.stopReason ?? null, blocked: false, safeReply: null, error: null, errorCategory: null };
  }

  /** A model turn answered by an `agents` stub: text, `{content, toolCalls}`, `{blocked, safeReply}` or `{error}`. */
  private fromStub(c: Conversation): TurnReply {
    const last = [...c.messages].reverse().find((m) => m.role === 'user');
    const request: Json = { agent: c.agent, message: String(last?.content ?? ''), turn: c.turns + 1 };
    this.backend.recordCall('model', { agent: c.agent, turn: c.turns + 1, mode: 'stub' });
    const found = this.backend.stubReply('agent', request);
    const base: TurnReply = { content: null, toolCalls: [], stopReason: null, blocked: false, safeReply: null, error: null, errorCategory: null };
    if (!found.found) {
      if (this.backend.lenient) return { ...base, content: `(local reply from ${this.info(c.agent).name}: no model runs here)` };
      this.backend.noteUnstubbed(`agent ${c.agent}: ${String(request.message).slice(0, 80)}`);
      return { ...base, error: `No agent stub matched ${c.agent}. Add one with stubs.agents in the test case or harness.agent(...).`, errorCategory: 'NOT_STUBBED' };
    }
    const reply = found.reply;
    if (typeof reply === 'string') return { ...base, content: reply };
    if (!reply || typeof reply !== 'object') return { ...base, content: JSON.stringify(reply) };
    if (reply.error) return { ...base, error: String(reply.error.message ?? reply.error), errorCategory: String(reply.error.code ?? 'AGENT_FAILED') };
    if (reply.blocked) return { ...base, blocked: true, safeReply: typeof reply.safeReply === 'string' ? reply.safeReply : null, content: reply.content ?? null };
    const content = reply.content === undefined || reply.content === null ? null : typeof reply.content === 'string' ? reply.content : JSON.stringify(reply.content);
    const toolCalls = this.toolCallsOf(reply.toolCalls);
    return { ...base, content: content ?? (toolCalls.length ? null : JSON.stringify(reply)), toolCalls, stopReason: reply.stopReason ?? null };
  }
}

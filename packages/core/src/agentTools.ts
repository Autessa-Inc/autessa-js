import type { AutessaClient } from './client';
import { AutessaError } from './errors';
import type { AgentTool, AgentToolInvokeResponse, AgentToolsListResponse, StoppedToolCall } from './generated/models';

export interface ListAgentToolsOptions {
  /** Which tools to list. Default both. */
  include?: ReadonlyArray<'builtin' | 'tenant'>;
  signal?: AbortSignal;
}

/** Lists the agent tools this key may run (built-in feature tools and your own tools). */
export async function listAgentTools(client: AutessaClient, options: ListAgentToolsOptions = {}): Promise<AgentTool[]> {
  const res = await client.request<AgentToolsListResponse>({
    method: 'GET',
    path: '/clients/agent-tools',
    query: { include: (options.include ?? ['builtin', 'tenant']).join(',') },
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return res.tools ?? [];
}

export interface InvokeAgentToolOptions {
  /**
   * Ties the call to a conversation, for history. With a `firewallId`, or for a tool that needs a verified person, it is the
   * signed session id: `Firewall.runAutessaTool` in `@autessa/firewall` gets one and asks the person for you.
   */
  sessionId?: string;
  /** Which external agent runs the tool: its firewall config decides, on Autessa's side. Without it there is no firewall. */
  firewallId?: string;
  /** Your own id for the person, exactly as the session was started with. From your server, never from the model. */
  subjectId?: string;
  /** The person speaks their answers, as on a phone call. */
  voice?: boolean;
  idempotencyKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxAttempts?: number;
}

/** Raised when a tool reported an error, or when the call was stopped (`isError: true`). */
export class ToolError extends AutessaError {
  readonly toolName: string;
  readonly output: unknown;
  /** Set when the call was stopped: why, and the verification to run when the person has to verify first. */
  readonly stopped: StoppedToolCall | undefined;
  constructor(toolName: string, output: unknown, stopped?: StoppedToolCall) {
    const { message, error } = (typeof output === 'object' && output !== null ? output : {}) as { message?: unknown; error?: unknown };
    const msg = [output, message, error].find((m): m is string => typeof m === 'string') ?? `Tool ${toolName} reported an error.`;
    super({ status: 200, code: 'tool_error', message: msg, details: { toolName, output } });
    this.toolName = toolName;
    this.output = output;
    this.stopped = stopped;
  }
}

/** Runs one agent tool and returns its raw response (`{output, isError}`), never throwing on isError. */
export async function invokeAgentToolRaw(
  client: AutessaClient,
  name: string,
  input: Record<string, unknown>,
  options: InvokeAgentToolOptions = {},
): Promise<AgentToolInvokeResponse> {
  return client.request<AgentToolInvokeResponse>({
    method: 'POST',
    path: `/clients/agent-tools/${encodeURIComponent(name)}/invoke`,
    body: {
      input,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      ...(options.firewallId ? { firewallId: options.firewallId } : {}),
      ...(options.subjectId ? { subjectId: options.subjectId } : {}),
      ...(options.voice ? { voice: true } : {}),
    },
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
  });
}

/** Runs one agent tool and returns its output. Throws ToolError when the tool reports an error or the call was stopped. */
export async function invokeAgentTool<T = unknown>(
  client: AutessaClient,
  name: string,
  input: Record<string, unknown>,
  options: InvokeAgentToolOptions = {},
): Promise<T> {
  const res = await invokeAgentToolRaw(client, name, input, options);
  if (res.isError || res.stopped) throw new ToolError(name, res.output, res.stopped);
  return res.output as T;
}

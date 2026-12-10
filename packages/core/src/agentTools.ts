import type { AutessaClient } from './client';
import { AutessaError } from './errors';
import type { AgentTool, AgentToolInvokeResponse, AgentToolsListResponse } from './generated/models';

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
  /** Ties the call to a conversation, for firewall checks and history. */
  sessionId?: string;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

/** Raised when a tool ran but reported an error (`isError: true`). */
export class ToolError extends AutessaError {
  readonly toolName: string;
  readonly output: unknown;
  constructor(toolName: string, output: unknown) {
    const msg =
      typeof output === 'string'
        ? output
        : typeof output === 'object' && output !== null && typeof (output as { message?: unknown }).message === 'string'
          ? (output as { message: string }).message
          : `Tool ${toolName} reported an error.`;
    super({ status: 200, code: 'tool_error', message: msg, details: { toolName, output } });
    this.toolName = toolName;
    this.output = output;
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
    body: { input, ...(options.sessionId ? { sessionId: options.sessionId } : {}) },
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

/** Runs one agent tool and returns its output. Throws ToolError when the tool reports an error. */
export async function invokeAgentTool<T = unknown>(
  client: AutessaClient,
  name: string,
  input: Record<string, unknown>,
  options: InvokeAgentToolOptions = {},
): Promise<T> {
  const res = await invokeAgentToolRaw(client, name, input, options);
  if (res.isError) throw new ToolError(name, res.output);
  return res.output as T;
}

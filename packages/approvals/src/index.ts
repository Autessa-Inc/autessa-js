import {
  type ApprovalDecision,
  AutessaError,
  type AutessaClient,
  type ClientLike,
  type InvokeAgentToolOptions,
  invokeAgentTool,
  type PollOptions,
  pollUntil,
  type RequestApprovalOutput,
  resolveClient,
} from '@autessa/core';

export type { ApprovalDecision } from '@autessa/core';

/** What to ask for. */
export interface ApprovalRequest {
  title: string;
  details?: string;
  /** Member emails or group names who may decide. Leave out for your company's default approvers. */
  approvers?: string[];
  /** Seconds people have to decide before the request expires (default 3600). */
  timeout?: number;
}

/** The final decision once a person (or the timeout) has decided. */
export interface FinalDecision {
  decision: 'APPROVED' | 'DENIED' | 'EXPIRED';
  /** Who decided (empty when it expired). */
  by?: string;
  /** When it was decided (ISO 8601). */
  at?: string;
}

/**
 * Ask a person to approve an action and wait for the answer.
 *
 *   const approvals = new Approvals();
 *   const { approvalId } = await approvals.request({ title: 'Refund $120 to order 1042?', timeout: 900 });
 *   const { decision } = await approvals.wait(approvalId);
 */
export class Approvals {
  readonly client: AutessaClient;

  constructor(client?: ClientLike) {
    this.client = resolveClient(client, 'approvals');
  }

  /** Sends an approval request to the approvers (or your company's default approvers). */
  async request(req: ApprovalRequest, options: InvokeAgentToolOptions = {}): Promise<RequestApprovalOutput> {
    const { timeout = 3600, ...rest } = req;
    const out = await invokeAgentTool<RequestApprovalOutput>(this.client, 'request_approval', { ...rest, timeoutSec: timeout }, options);
    if (!out || typeof out.approvalId !== 'string') {
      throw new AutessaError({ status: 0, code: 'invalid_response', message: 'request_approval did not return an approvalId.' });
    }
    return out;
  }

  /** The current state of an approval, including PENDING. */
  get(approvalId: string, options: InvokeAgentToolOptions = {}): Promise<ApprovalDecision> {
    return invokeAgentTool<ApprovalDecision>(this.client, 'get_approval', { approvalId }, options);
  }

  /** Waits until the approval is APPROVED, DENIED or EXPIRED. Polls every 3 s by default. */
  async wait(approvalId: string, poll: PollOptions = {}): Promise<FinalDecision> {
    const d = await pollUntil(
      () => this.get(approvalId),
      (x) => x.decision !== 'PENDING',
      { intervalMs: 3000, timeoutMs: 24 * 60 * 60_000, ...poll },
      `approval ${approvalId}`,
    );
    return {
      decision: d.decision as FinalDecision['decision'],
      ...(d.by ? { by: d.by } : {}),
      ...(d.at ? { at: d.at } : {}),
    };
  }

  /** Requests approval and waits for the decision in one call. */
  async requestAndWait(req: ApprovalRequest, poll: PollOptions = {}): Promise<FinalDecision & { approvalId: string }> {
    const { approvalId } = await this.request(req);
    return { approvalId, ...(await this.wait(approvalId, poll)) };
  }
}

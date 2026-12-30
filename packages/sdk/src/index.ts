/**
 * Every Autessa feature in one install. The main classes are exported at the top level; each feature's
 * full API is also under its own namespace (`firewall`, `redact`, `rag`, ...), where names can't collide.
 *
 *   import { Firewall, Redact, stops } from '@autessa/sdk';
 *   import { firewall } from '@autessa/sdk'; // firewall.withheldToolNames(...)
 */
export * as core from '@autessa/core';
export * as firewall from '@autessa/firewall';
export * as redact from '@autessa/redact';
export * as rag from '@autessa/rag';
export * as messaging from '@autessa/messaging';
export * as phone from '@autessa/phone';
export * as webinars from '@autessa/webinars';
export * as evals from '@autessa/evals';
export * as approvals from '@autessa/approvals';
export * as cards from '@autessa/cards';
export * as bank from '@autessa/bank';
export * as connectors from '@autessa/connectors';
export * as agents from '@autessa/agents';
export * as synth from '@autessa/synth';

export {
  AutessaClient,
  AutessaError,
  AuthError,
  PermissionError,
  NotFoundError,
  ValidationError,
  RateLimitError,
  ServerError,
  ConnectionError,
  TimeoutError,
  BudgetError,
  ToolError,
  verifyWebhook,
  keyHintFor,
  KEY_REQUIREMENTS,
  VERSION,
  type AutessaClientOptions,
  type ClientLike,
} from '@autessa/core';
export { Firewall, decide, stops, failModeApplies, withheldToolNames, safeReplyOf, type InspectRequest, type InspectResponse, type CheckOptions } from '@autessa/firewall';
export { Redact, ChunkUploader } from '@autessa/redact';
export { Rag, Drive } from '@autessa/rag';
export { Messaging } from '@autessa/messaging';
export { Phone } from '@autessa/phone';
export { Webinars, embedSnippet, mountWebinar } from '@autessa/webinars';
export { Evals } from '@autessa/evals';
export { Approvals } from '@autessa/approvals';
export { AutessaCards, CardDetails } from '@autessa/cards';
export { Bank, Payments } from '@autessa/bank';
export { Connectors, ServiceResponse } from '@autessa/connectors';
export { Agents, Conversation } from '@autessa/agents';
export { Synth } from '@autessa/synth';

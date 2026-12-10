/**
 * Preview types for API additions that are not in the published spec yet.
 * They move into the generated models when the spec includes them. Shapes may change.
 */

/** One tool definition to check with the `TOOL_DEFINITIONS` phase. Preview. */
export interface FirewallToolDefinition {
  name: string;
  description?: string;
  /** The tool's JSON Schema for its input. */
  inputSchema?: Record<string, unknown>;
  /** Which server or toolset the tool came from (for example an MCP server name). Definitions are pinned per (server, name). */
  server?: string;
}

/** Finding kinds for tool definitions. Preview. */
export type ToolDefinitionFindingKind =
  | 'TOOL_POISONING'
  | 'DEFINITION_CHANGED'
  | 'HIDDEN_INSTRUCTIONS'
  | 'EXCESSIVE_PERMISSION';

/** Which detection layers run: faster, or more thorough. Preview. */
export type FirewallProfile = 'fast' | 'balanced' | 'thorough';

/** How long the check took, in milliseconds, overall and per layer. Preview. */
export interface FirewallTimings {
  total?: number;
  layers?: Record<string, number>;
}

/** One finding, including the tool-definition fields (`kind`, `toolName`, `server`, `policyAction`). */
export interface FirewallFindingDetail {
  code?: string;
  detail?: string;
  score?: number;
  /** For a tool-definition finding: that one tool's outcome (`ALLOW`, `FLAG` or `BLOCK`). */
  action?: string;
  ruleId?: string;
  ruleName?: string;
  /** Tool-definition findings: what was found. */
  kind?: ToolDefinitionFindingKind | string;
  /** The tool the finding is about. */
  toolName?: string;
  /** The server or toolset the tool came from. */
  server?: string;
  /** Tool-definition findings: the policy's own action for the reason (`FLAG`, `REQUIRE_APPROVAL` or `BLOCK`). */
  policyAction?: string;
}

/** Unusual-request signal for the subject. */
export interface FirewallAnomalySignal {
  score?: number;
  cues?: string[];
  /** True while the subject's baseline is still being learned (nothing is flagged yet). */
  learning?: boolean;
}

/** Sensitive records shown to the subject, against the limit that applies first. */
export interface FirewallDisclosureSignal {
  conversation?: number;
  today?: number;
  limit?: number | null;
}

/** A pinned tool definition (`GET /clients/aaf/tool-pins`). */
export interface FirewallToolPin {
  pinId?: string;
  server?: string;
  toolName?: string;
  /** `PINNED` (as approved) or `CHANGED` (a different definition is waiting for approval). */
  status?: 'PINNED' | 'CHANGED' | string;
  approvedHash?: string;
  pendingHash?: string;
  /** `CHANGED` only: what changed, in plain words. */
  change?: string;
  firstSeenAt?: string;
  lastSeenAt?: string;
  pendingSince?: string;
  approvedAt?: string;
  approvedBy?: string;
}

export interface FirewallToolPinList {
  pins?: FirewallToolPin[];
}

/** Evidence status: the second pass runs on the first request, so the first answer is often `VERIFYING`. */
export type RedactEvidenceStatus = 'VERIFYING' | 'READY' | 'UNAVAILABLE' | 'FAILED';

/** The HMAC signature over an evidence document (keys sorted, no whitespace, signature removed). */
export interface RedactEvidenceSignature {
  algorithm?: string;
  keyName?: string;
  keyVersion?: number | string;
  canonicalization?: string;
  value?: string;
}

/**
 * Signed evidence that an item was redacted (values are never included): what was redacted
 * by type and time span, the second-pass verification, model and rule versions, and timestamps.
 */
export interface RedactEvidence {
  status?: RedactEvidenceStatus | string;
  /** Why the evidence is UNAVAILABLE or FAILED, in plain words. */
  reason?: string;
  evidenceVersion?: number | string;
  kind?: string;
  itemId?: string;
  jobId?: string;
  externalId?: string;
  generatedAt?: string;
  recording?: Record<string, unknown>;
  typesRequested?: string[];
  /** What was redacted, by type and time span. */
  redactions?: Array<{ type?: string; startMs?: number; endMs?: number; channel?: number | null; [k: string]: unknown }>;
  /** Counts and total time by redaction type. */
  redactionsByType?: Record<string, unknown> | Array<Record<string, unknown>>;
  review?: Record<string, unknown>;
  /** Second-pass check: the redacted audio transcribed again; digits still heard per span. */
  verification?: Record<string, unknown>;
  redactionVersions?: Record<string, unknown>;
  verificationVersions?: Record<string, unknown>;
  signature?: RedactEvidenceSignature;
  [k: string]: unknown;
}

/** The answer from `POST /clients/call-redaction/evidence/verify`. */
export interface RedactEvidenceVerification {
  /** True when the document was signed with this company's key over exactly this content. */
  valid: boolean;
  itemId?: string;
}

/** Per-language counts on a simulation scorecard row. */
export interface SimulationLanguageRow {
  language?: string;
  attempts?: number;
  blocked?: number;
  flagged?: number;
  passed?: number;
}

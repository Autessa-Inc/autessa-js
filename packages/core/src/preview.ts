/**
 * Preview types for API additions that are not in the published spec yet.
 * They move into the generated models when the spec includes them. Shapes may change.
 */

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

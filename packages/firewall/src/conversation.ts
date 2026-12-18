import { ValidationError } from '@autessa/core';

/** Conversation ids that are a placeholder or a bug, never one conversation. Compared ignoring the case of A to Z. */
export const CONVERSATION_ID_PLACEHOLDERS: readonly string[] = [
  '00000000-0000-0000-0000-000000000000',
  '[object object]',
  'anonymous',
  'chat',
  'conversation',
  'conversation-id',
  'conversation_id',
  'conversationid',
  'default',
  'default-session',
  'demo',
  'demo-session',
  'example',
  'my-conversation',
  'my-session',
  'nan',
  'none',
  'null',
  'placeholder',
  'session',
  'session-id',
  'session_id',
  'sessionid',
  'test',
  'test-session',
  'testing',
  'undefined',
  'unknown',
  'web-chat',
  'webchat',
];
export const MIN_CONVERSATION_ID_BYTES = 8;
export const MAX_CONVERSATION_ID_BYTES = 1024;

const placeholders = new Set(CONVERSATION_ID_PLACEHOLDERS);

function refuse(code: string, message: string): never {
  throw new ValidationError({ status: 400, code, message });
}

/** Throws a `ValidationError` when `id` can't stand for one conversation. The id is used exactly as given. */
export function checkConversationId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || id === '') {
    refuse('CONVERSATION_ID_TOO_SHORT', 'The firewall needs your conversation id, so one conversation never mixes with another.');
  }
  if (placeholders.has(id.replace(/[A-Z]/g, (c) => c.toLowerCase()))) {
    refuse('CONVERSATION_ID_PLACEHOLDER', `"${id}" is a placeholder, not a conversation id. Every conversation needs its own.`);
  }
  const size = new TextEncoder().encode(id).length;
  if (size < MIN_CONVERSATION_ID_BYTES) {
    refuse('CONVERSATION_ID_TOO_SHORT', `The conversation id is too short (at least ${MIN_CONVERSATION_ID_BYTES} bytes). Add a prefix to it, for example "support-chat-42".`);
  }
  if (size > MAX_CONVERSATION_ID_BYTES) {
    refuse('CONVERSATION_ID_TOO_LONG', `The conversation id is too long (at most ${MAX_CONVERSATION_ID_BYTES} bytes).`);
  }
}

/** What a browser build gets for `@autessa/firewall/signing`: no signing code, only a clear error. */
import { AutessaError } from '@autessa/core';

function refuse(): never {
  throw new AutessaError({
    status: 0,
    code: 'SESSION_SIGNING_IN_BROWSER',
    message: 'Session ids are signed on your server, never in a browser. Send the browser the signed id instead.',
  });
}

export const parseSessionSecret = refuse;
export const sessionSignedInput = refuse;
export const deriveSession = refuse;
export const signSession = refuse;
export const signConversation = refuse;
export { checkConversationId } from './conversation';

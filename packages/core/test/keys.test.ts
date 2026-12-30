import { describe, expect, it } from 'vitest';
import { KEY_REQUIREMENTS, keyHintFor, keyRequirementFor, toAutessaError } from '../src/index';

describe('key hints', () => {
  it('maps every feature path to the key that works for it', () => {
    const kind = (path: string) => keyRequirementFor(path)?.key;
    expect(kind('/clients/aaf/inspect')).toBe('developer');
    expect(kind('/clients/call-redaction/redact')).toBe('developer');
    expect(kind('/clients/evaluations/simulations')).toBe('developer');
    expect(kind('/clients/synthetic-data/jobs')).toBe('developer');
    expect(kind('/clients/agent-tools/invoke')).toBe('developer');
    expect(kind('/clients/autessadb/query')).toBe('developer');
    expect(kind('/clients/autessadb-drive/files')).toBe('developer');
    expect(kind('/clients/agents/ag_1/messages')).toBe('developer');
    expect(kind('/clients/agents/model-turn')).toBe('developer');
    expect(kind('/clients/phone/numbers')).toBe('developer');
    expect(kind('/clients/cards/intents')).toBe('api');
    expect(kind('/clients/deploy/preview')).toBe('deploy');
    expect(kind('/clients/unknown/x')).toBeUndefined();
    expect(kind(undefined as unknown as string)).toBeUndefined();
  });

  it('picks the longest prefix and ignores the query string', () => {
    expect(keyRequirementFor('/clients/autessadb-drive/files')?.feature).toBe('RAG (Drive)');
    expect(keyRequirementFor('/clients/autessadb/query?resourceId=t')?.feature).toBe('RAG (tables)');
    expect(keyRequirementFor('/clients/agents/model-turn')?.need).toMatch(/Run agents locally/);
    expect(keyRequirementFor('/clients/agents/ag_1')?.need).toMatch(/reaches only the agents you can open/);
  });

  it('the free key now covers RAG, agents and phone', () => {
    // The free developer key acts as its owner, so RAG, agents and phone all take the developer key.
    for (const path of ['/clients/autessadb/query', '/clients/autessadb-drive/files', '/clients/agents/ag_1/messages',
      '/clients/agents/model-turn', '/clients/phone/numbers/search']) {
      const r = keyRequirementFor(path)!;
      expect(r.key, path).toBe('developer');
      expect(r.need).toContain('https://builder.autessa.com/get-api-key');
      expect(keyHintFor(path)).not.toContain('Settings > API keys with');
    }
    expect(keyRequirementFor('/clients/phone/numbers')?.need).toContain('made by a company admin');
    expect(keyRequirementFor('/clients/agents/model-turn')?.need).toContain('A deploy key with "Run agents locally" also works');
    expect(keyRequirementFor('/clients/deploy/preview')?.key).toBe('deploy');
  });

  it('says which feature, which key works, and where to set it', () => {
    expect(keyHintFor('/clients/aaf/inspect')).toBe(
      "This key can't use the firewall (Firewall). Developer keys (from Get a free API key) cover the firewall, SecurePass, evals, synthetic data, agent tools (messaging, approvals, MCP tools), RAG (tables and Drive) and agents. Made by a company admin, they also cover phone and running agents on Autessa's models. Get one at https://builder.autessa.com/get-api-key, or create a key in Settings > API keys that is allowed to use this feature. Set it as AUTESSA_API_KEY, or pass { apiKey } to the client.",
    );
    expect(keyHintFor('/clients/autessadb/query')).toBe(
      "This key can't search or read this table (RAG (tables)). Use a developer key from https://builder.autessa.com/get-api-key. It acts as you, so it reaches only the tables you can open: ask whoever owns this table to share it with you, or ask a company admin. Older free keys don't reach tables, so create a new one. Set it as AUTESSA_API_KEY, or pass { apiKey } to the client.",
    );
    expect(keyHintFor('/clients/phone/numbers')).toMatch(/Phone numbers permission/);
    expect(keyHintFor('/clients/deploy/apply')).toMatch(/company admin creates in Settings > Deploy keys.*"Preview changes".*"Deploy".*deployKeyEnv/);
    expect(keyHintFor('/clients/aaf/inspect', 'missing')).toMatch(/^Firewall needs a key\./);
    expect(keyHintFor('/clients/other')).toBeUndefined();
  });

  it('every row has a prefix under /clients/ and a plain hint', () => {
    for (const r of KEY_REQUIREMENTS) {
      expect(r.prefix.startsWith('/clients/')).toBe(true);
      expect(keyHintFor(r.prefix)).toMatch(/^This key can't /);
    }
  });

  it('toAutessaError adds the hint on 401 and 403 only, keeping the server message', () => {
    const e401 = toAutessaError({ status: 401, body: { errors: ['Invalid API Key'] }, path: '/clients/agents/ag_1/messages' });
    expect(e401.message).toBe('Invalid API Key');
    expect(e401.hint).toMatch(/reaches only the agents you can open/);
    expect(toAutessaError({ status: 403, body: { errors: ['Forbidden'] }, path: '/clients/evaluations/x' }).hint).toMatch(/Developer keys/);
    expect(toAutessaError({ status: 404, body: {}, path: '/clients/aaf/inspect' }).hint).toBeUndefined();
    expect(toAutessaError({ status: 401, body: {}, path: '/somewhere' }).hint).toBeUndefined();
  });

  it('gives no key hint when the message already says what is wrong', () => {
    const path = '/clients/aaf/inspect';
    const missing = "This API key doesn't have AAF_CONFIG_MANAGE, which this AI Application Firewall API needs. Only a company admin can add it to a key.";
    expect(toAutessaError({ status: 403, body: { errors: [missing] }, path }).hint).toBeUndefined();
    expect(toAutessaError({ status: 401, body: { errors: ['API Key is disabled.'] }, path }).hint).toBeUndefined();
    const session = { errorCode: 'SESSION_SUBJECT_MISMATCH', errorMessage: 'This session belongs to another subjectId.' };
    expect(toAutessaError({ status: 403, body: session, path }).hint).toBeUndefined();
  });

  it('says to check a wrong key, not to get another one', () => {
    for (const message of ['Invalid API Key.', 'Invalid or expired credential.']) {
      const { hint } = toAutessaError({ status: 401, body: { errors: [message] }, path: '/clients/aaf/inspect' });
      expect(hint).toBe('The key is wrong, or it was deleted. Use the whole key, <keyId>:<secret>. Set it as AUTESSA_API_KEY, or pass { apiKey } to the client.');
    }
    expect(toAutessaError({ status: 401, body: { errors: ['Invalid API Key.'] }, path: '/clients/deploy/apply' }).hint).toMatch(/^The key is wrong, or it was deleted\. Use the whole key\. Set it in/);
  });

  it('no key hint when the 401 or 403 is not an Autessa error body (an edge, firewall or proxy page)', () => {
    const path = '/clients/aaf/inspect';
    for (const body of ['<html><body><h1>403 Forbidden</h1></body></html>', {}, { message: 'Forbidden' }, new Uint8Array([60, 104])]) {
      expect(toAutessaError({ status: 403, body, path }).hint).toBeUndefined();
      expect(toAutessaError({ status: 401, body, path }).hint).toBeUndefined();
    }
    expect(toAutessaError({ status: 403, body: '<html>403 Forbidden</html>', path }).message).toBe('<html>403 Forbidden</html>');
    // Autessa's own shapes still get it.
    for (const body of [{ errors: ['Nope'] }, { errorCode: 'FORBIDDEN', errorMessage: 'Nope' }, { error: { message: 'Nope' } }, { status: 403, error: 'Forbidden', path }]) {
      expect(toAutessaError({ status: 403, body, path }).hint).toMatch(/^This key can't /);
    }
  });

  it('a 403 that names one tool, table or Drive says the key may use the feature but not that item', () => {
    const tool = toAutessaError({ status: 403, body: { errors: ["This API key doesn't have permission to use this tool"] },
      path: '/clients/agent-tools/autessadb_search/invoke' });
    expect(tool.hint).toBe("This key can reach Agent tools (messaging, approvals, MCP tools), but isn't allowed to use this tool. "
      + 'Ask whoever owns it to share it with you, or ask a company admin to give the key access in Settings > API keys.');
    expect(toAutessaError({ status: 403, body: { errors: ["This key can't read this Drive"] }, path: '/clients/agent-tools/drive_search/invoke' })
      .hint).toMatch(/isn't allowed to use this Drive/);
    // A 401 is about the key itself, whatever the message names.
    expect(toAutessaError({ status: 401, body: { errors: ['Not allowed for this tool'] }, path: '/clients/agent-tools/y/invoke' })
      .hint).toMatch(/^This key can't run agent tools/);
    // A key refused for the whole feature still gets the which-key advice.
    expect(toAutessaError({ status: 403, body: { errors: ["This key can't call this API."] }, path: '/clients/agent-tools/x/invoke' })
      .hint).toMatch(/^This key can't run agent tools/);
  });
});

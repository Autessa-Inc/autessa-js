import { describe, expect, it } from 'vitest';
import * as sdk from '../src/index';
import * as firewallPkg from '@autessa/firewall';
import * as redactPkg from '@autessa/redact';
import * as cardsPkg from '@autessa/cards';
import * as bankPkg from '@autessa/bank';
import { mockFetch, noSleep, TEST_KEY } from '../../core/test/mockFetch';

describe('@autessa/sdk', () => {
  it('exports every feature class at the top level, the same objects as the feature packages', () => {
    for (const name of ['Firewall', 'Redact', 'Rag', 'Drive', 'Messaging', 'Phone', 'Evals', 'Approvals', 'AutessaCards', 'CardDetails', 'Bank', 'Payments', 'Connectors', 'Agents', 'Conversation', 'Synth', 'AutessaClient', 'AutessaError', 'stops', 'withheldToolNames', 'keyHintFor']) {
      expect(typeof (sdk as Record<string, unknown>)[name], name).toBe('function');
    }
    expect(sdk.Firewall).toBe(firewallPkg.Firewall);
    expect(sdk.Redact).toBe(redactPkg.Redact);
    expect(sdk.AutessaCards).toBe(cardsPkg.AutessaCards);
    expect(sdk.Bank).toBe(bankPkg.Bank);
    expect(sdk.Payments).toBe(bankPkg.Payments);
  });

  it('exports each feature as a namespace', () => {
    for (const ns of ['core', 'firewall', 'redact', 'rag', 'messaging', 'phone', 'evals', 'approvals', 'cards', 'bank', 'connectors', 'agents', 'synth']) {
      expect(typeof (sdk as Record<string, unknown>)[ns], ns).toBe('object');
    }
    expect(sdk.firewall.stops).toBe(firewallPkg.stops);
    expect(sdk.redact.isItemDone).toBe(redactPkg.isItemDone);
    expect(sdk.cards.modelSummary).toBe(cardsPkg.modelSummary);
    expect(sdk.bank.Bank).toBe(bankPkg.Bank);
  });

  it('features share one client', async () => {
    const mock = mockFetch([{ json: { action: 'MONITOR', enforced: false } }]);
    const client = new sdk.AutessaClient({ apiKey: TEST_KEY, fetch: mock.fetch, sleep: noSleep });
    const verdict = await new sdk.Firewall(client, { firewallId: 'fw_test' }).checkInput('aafs1.test.signed.1.sig', 'hello');
    expect(sdk.stops(verdict)).toBe(false);
    expect(new sdk.Redact(client).client.hasApiKey).toBe(true);
  });
});

/** What a project says about the AI Application Firewall: written to the manifest, and refused here in the deploy API's words. */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent, App, ExternalAgent, FirewallPolicy, CompanyFirewallSettings, McpServer, PhoneNumber, Project, Tool, type AgentFirewall } from '../src/constructs';
import { projectToManifest, yamlToManifest } from '../src/build';
import { renderOutcome } from '../src/diff';
import { checkManifest } from '../src/harness/core/checks';
import { FIREWALL_SETTINGS, firewallConfigProblems, firewallProblems, settingProblems, type SettingSchema } from '../src/harness/core/firewall';
import { firewallSettings } from '../../../scripts/firewall-settings';
import fixtures from './fixtures/firewall-parity.json';

const tmp = (): string => mkdtempSync(join(tmpdir(), 'autessa-firewall-'));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const manifest = (p: Project, dir = tmp()): any => projectToManifest(p, dir).manifest;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const yaml = (resources: Record<string, unknown>, more: object = {}): any => yamlToManifest({ name: 'y', resources, ...more }, tmp()).manifest;

/** Everything that can be set, as `tools.list[].permission`. */
function settable(schema: SettingSchema, at = ''): string[] {
  if (schema.properties) return Object.entries(schema.properties).flatMap(([k, v]) => settable(v, at ? `${at}.${k}` : k));
  if (schema.items?.properties) return settable(schema.items, `${at}[]`);
  return [at];
}

function written(value: unknown, at = ''): string[] {
  if (Array.isArray(value) && value.length && typeof value[0] === 'object') return value.flatMap((v) => written(v, `${at}[]`));
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return Object.entries(value).flatMap(([k, v]) => written(v, at ? `${at}.${k}` : k));
  return [at];
}

/** The project of fixtures/firewall-parity.json, which every language's CDK writes the same. */
function everything(): Project {
  const p = new Project({ name: 'support-desk' });
  const docs = new McpServer(p, 'Docs', { url: 'https://mcp.example.test' });
  const check = new Tool(p, 'CheckCaller', { tool: { toolConfig: { toolType: 'API_CALL', config: {} } } });
  const pay = new Tool(p, 'Pay', {
    tool: { toolConfig: { toolType: 'API_CALL', config: {} } },
    authGate: { methods: ['PASSPHRASE', 'APP_RECORD'], passphrase: 'Support team', verifiedForMinutes: 10, verifierTool: check, verifyFields: [{ name: 'pin', prompt: 'Key in your PIN', minDigits: 4, maxDigits: 6 }], subjectArg: 'account' },
    disclosure: { returnsSensitiveData: 'YES', countBy: 'DISTINCT_VALUES', recordPath: 'rows[].id', label: 'customers' },
    toolCallChecks: { promptInjectionInResults: 'BLOCK', secretsInToolCalls: 'REDACT', sensitiveDataInToolCalls: { creditCard: 'BLOCK', ssn: 'BLOCK', bankAccount: 'REDACT', iban: 'REDACT', driversLicense: 'MONITOR', email: 'MONITOR', phone: 'OFF', ipAddress: 'OFF' } },
  });
  const checks: NonNullable<NonNullable<AgentFirewall['tools']>['defaults']> = {
    permission: 'VERIFY_FIRST',
    returnsSensitiveData: 'UNKNOWN',
    verification: { methods: ['AUTHENTICATOR_CODE'], verifiedForMinutes: 5 },
    toolCallChecks: { promptInjectionInResults: 'BLOCK', secretsInToolCalls: 'BLOCK', sensitiveDataInToolCalls: { creditCard: 'BLOCK', ssn: 'BLOCK', bankAccount: 'BLOCK', iban: 'BLOCK', driversLicense: 'BLOCK', email: 'OFF', phone: 'OFF', ipAddress: 'OFF' } },
    descriptionChecks: { promptInjection: 'BLOCK', tooMuchAccess: 'MONITOR' },
  };
  const shared: AgentFirewall = {
    status: 'ON',
    ifACheckCantRun: 'BLOCK_SENSITIVE_TOOLS',
    blockedResponseText: 'Please call us.',
    userInputs: { promptInjection: 'BLOCK', pressureTactics: 'MONITOR', syntheticVoice: 'VERIFY_FIRST', callerId: 'MONITOR', unusualBehavior: 'MONITOR' },
    aiJudge: { status: 'ON', checks: ['promptInjection', 'pressureTactics'] },
    verification: { skipMethods: ['WORD_OF_THE_DAY', 'PASSPHRASE'] },
  };
  new Agent(p, 'Helper', {
    instructions: 'Help.',
    tools: [{ tool: pay, permission: 'WAIT_FOR_APPROVAL' }, check],
    mcpServer: docs,
    firewall: {
      ...shared,
      tools: { defaults: checks, list: [{ tool: 'search_docs', mcpServerId: docs, recordPath: 'results', ...checks, permission: 'ALLOWED' }] },
      data: { sensitiveRecordLimits: [{ toolId: pay, max: 20, scope: 'PERSON', window: 'DAY', action: 'WAIT_FOR_APPROVAL' }, { tool: 'search_docs', mcpServerId: 'Docs', max: 5, scope: 'CONVERSATION' }] },
      destinations: { websites: { allow: 'ONLY_LISTED', list: ['example.com'], ifNotAllowed: 'WAIT_FOR_APPROVAL' }, email: { allow: 'ALL_EXCEPT_LISTED', list: ['*@example.org'], ifNotAllowed: 'BLOCK' }, afterReadingSensitiveData: 'VERIFY_FIRST' },
    },
  });
  const bot = new ExternalAgent(p, 'VoiceBot', {
    name: 'Voice bot',
    firewall: {
      ...shared,
      agentResponseChecks: { secrets: 'REDACT', sensitiveData: { creditCard: 'REDACT', ssn: 'REDACT', bankAccount: 'REDACT', iban: 'REDACT', driversLicense: 'REDACT', email: 'OFF', phone: 'OFF', ipAddress: 'OFF' }, toolLeak: 'BLOCK', policy: { rules: [{ rule: 'Never give medical advice.', action: 'BLOCK' }] } },
      tools: { list: [{ tool: 'refund', mcpServer: 'shop', permission: 'VERIFY_FIRST' }] },
      data: { sensitiveRecordLimits: [{ tool: 'refund', mcpServer: 'shop', max: 3, scope: 'AGENT', window: 'HOUR', action: 'MONITOR' }] },
    },
  });
  new ExternalAgent(p, 'Plain');
  new PhoneNumber(p, 'MainLine', { number: '+12065550100', routing: { externalAgent: { url: 'wss://agent.example.test/ws', mode: 'AUDIO', firewallId: bot } } });
  new CompanyFirewallSettings(p, 'Security', {
    wordOfTheDay: { status: 'ON', visibleTo: ['Developer'], timeZone: 'America/New_York', dailyReminder: 'ON', duressWord: { status: 'ON', alsoAlert: ['{{alertEmail}}'] } },
    methods: ['PASSPHRASE', 'AUTHENTICATOR_CODE'],
    passphrase: 'Support team',
    verifiedForMinutes: 20,
    maxAttempts: 5,
    lockoutMinutes: 30,
    lockoutEnds: 'ADMIN_UNLOCKS',
  });
  p.variable('alertEmail');
  return p;
}

describe('the settings', () => {
  it('are the ones in the API spec, with the same values and limits', () => {
    const root = join(__dirname, '../../..');
    const spec = JSON.parse(readFileSync(join(root, 'openapi/autessa-openapi.json'), 'utf8'));
    const generated = readFileSync(join(root, 'packages/cdk/src/harness/core/firewall-settings.json'), 'utf8').replace(/\r\n/g, '\n');
    expect(generated).toBe(firewallSettings(spec.components.schemas));
    expect(Object.keys(FIREWALL_SETTINGS.agentFirewall.properties!)).toEqual(expect.arrayContaining(['status', 'userInputs', 'tools', 'verification']));
  });

  it('can all be written in code, and arrive in the manifest as every language writes it', () => {
    const m = manifest(everything());
    expect(m).toEqual(fixtures.manifest);
    const r = m.resources;
    const agents = new Set([...written(r.agents[0].firewall), ...written(r.externalAgents[0].firewall)]);
    expect(settable(FIREWALL_SETTINGS.agentFirewall).filter((s) => !agents.has(s))).toEqual([]);
    expect(settable(FIREWALL_SETTINGS.companyFirewallSettings).filter((s) => !written(r.companyFirewallSettings[0].settings).includes(s))).toEqual([]);
    const pay = r.tools.find((t: { logicalId: string }) => t.logicalId === 'Pay').tool;
    for (const block of ['authGate', 'disclosure', 'toolCallChecks'] as const) expect(settable(FIREWALL_SETTINGS[block]).filter((s) => !written(pay[block]).includes(s))).toEqual([]);
  });

  it('come back from a pulled autessa.yaml unchanged', () => {
    const { resources, variables } = structuredClone(fixtures.manifest);
    const back = yaml(resources, { variables });
    expect(back.resources).toEqual(resources);
  });

  it('are checked by the offline checks too', () => {
    const findings = checkManifest({ manifest: manifest(everything()), sources: {}, localSecrets: null, parse: () => '' });
    expect(findings.errors).toEqual([]);
  });
});

describe('mistakes', () => {
  it.each(fixtures.mistakes)('$name', ({ resources, message, ...rest }) => {
    let said = '';
    try {
      yaml(structuredClone(resources) as unknown as Record<string, unknown>, rest);
    } catch (e) {
      said = (e as Error).message;
    }
    expect(said).toBe(message);
    const m = { schemaVersion: 2, resources, ...rest };
    expect(checkManifest({ manifest: m, sources: {}, localSecrets: null, parse: () => '' }).errors.map((e) => e.message)).toContain(message);
  });

  it('are refused where they are written', () => {
    const p = new Project({ name: 'x' });
    expect(() => new Agent(p, 'A', { firewall: { userInputs: { promptInjection: 'STOP' as 'BLOCK' } } })).toThrow('Agent A, firewall: userInputs.promptInjection must be OFF, MONITOR, VERIFY_FIRST, WAIT_FOR_APPROVAL or BLOCK, not "STOP".');
    expect(() => new ExternalAgent(p, 'B', { firewall: { userInputs: { callerId: 'WAIT_FOR_APPROVAL' } } })).toThrow(/^ExternalAgent B, firewall: userInputs.callerId can't be WAIT_FOR_APPROVAL on an external agent/);
    expect(() => new ExternalAgent(p, 'C', { firewallId: 'fw_mine' } as never)).toThrow('Autessa makes the firewallId');
    expect(() => new Tool(p, 'D', { toolCallChecks: { secretsInToolCalls: 'YES' as 'BLOCK' } })).toThrow(/^Tool D: toolCallChecks.secretsInToolCalls must be /);
    new CompanyFirewallSettings(p, 'S', {});
    expect(() => new CompanyFirewallSettings(p, 'T', {})).toThrow('the project has them already, as S');
    expect(() => new CompanyFirewallSettings(new Project({ name: 'y' }), 'S', { passphrases: ['open sesame'] } as never)).toThrow(/^CompanyFirewallSettings S: passphrases never go in a project\.(?!.*sesame)/);
  });

  it('how people verify is refused on an agent, and says where it is set', () => {
    for (const [name, value] of Object.entries({ methods: ['PASSPHRASE'], passphrase: 'Support team', verifiedForMinutes: 20, maxAttempts: 4, lockoutMinutes: 25, lockoutEnds: 'AFTER_TIME' })) {
      for (const external of [false, true]) {
        expect(firewallConfigProblems({ verification: { [name]: value } }, external)).toEqual([
          `"verification.${name}" isn't a setting. How people verify is set for the whole company, in Company Firewall Settings. verification.skipMethods lists the ways that this agent doesn't use.`,
        ]);
      }
    }
    // A tool's own ways are still its own.
    expect(firewallConfigProblems({ tools: { list: [{ tool: 'refund', verification: { methods: ['PASSPHRASE'], verifiedForMinutes: 5 } }] } }, true)).toEqual([]);
  });

  it('an agent has no rules of its own', () => {
    for (const external of [false, true]) {
      expect(firewallConfigProblems({ customRules: [] }, external)).toEqual([
        '"customRules" isn\'t a setting. The settings are status, ifACheckCantRun, blockedResponseText, agentResponseChecks, userInputs, tools, data, destinations, aiJudge, verification.',
      ]);
    }
  });

  it('a variable stands in for any value, and is left to the deploy', () => {
    const p = new Project({ name: 'x' });
    const on = p.variable('on');
    new Agent(p, 'A', { firewall: { status: on.token, verification: { skipMethods: '{{skip}}' as never }, data: { sensitiveRecordLimits: [{ max: '{{max}}', scope: 'AGENT', window: 'DAY' }] } } });
    expect(manifest(p).resources.agents[0].firewall.status).toBe('{{on}}');
  });

  it('a variable or null in place of a list or an entry of one is left alone too', () => {
    for (const list of ['{{tools}}', ['{{tool}}'], [null], null]) {
      expect(firewallProblems({ resources: { agents: [{ logicalId: 'A', firewall: { tools: { list }, data: { sensitiveRecordLimits: list } } }] } })).toEqual([]);
      expect(firewallProblems({ resources: { externalAgents: [{ logicalId: 'B', firewall: { tools: { list }, data: { sensitiveRecordLimits: list } } }] } })).toEqual([]);
    }
  });

  it('a value in the Company Firewall Settings is never repeated, in case it is a secret in the wrong place', () => {
    const project = new Project({ name: 'p' });
    const make = () => new CompanyFirewallSettings(project, 'S', { wordOfTheDay: { status: 'open sesame' as 'ON' } });
    expect(make).toThrow('CompanyFirewallSettings S: wordOfTheDay.status must be ON or OFF.');
    expect(firewallProblems({ resources: { companyFirewallSettings: [{ logicalId: 'S', settings: { wordOfTheDay: { status: 'open sesame' } } }] } })).toEqual([
      'Company Firewall Settings "S": wordOfTheDay.status must be ON or OFF.',
    ]);
    for (const settings of [{ passphrases: ['open sesame'] }, { passphrase: 'open sesame'.repeat(10) }, { methods: ['open sesame'] }]) {
      const said = firewallProblems({ resources: { companyFirewallSettings: [{ logicalId: 'S', settings }] } });
      expect(said).toHaveLength(1);
      expect(said[0]).not.toContain('sesame');
    }
  });

  it('null puts a setting back to its default, so it is never wrong', () => {
    expect(settingProblems(FIREWALL_SETTINGS.agentFirewall, { status: null, tools: null })).toEqual([]);
  });
});

describe('what is gone', () => {
  it('a FirewallPolicy, in code and in autessa.yaml, says what to do instead', () => {
    const p = new Project({ name: 'x' });
    const gone = /Firewall policies are gone: each agent has its own firewall config/;
    expect(() => new FirewallPolicy(p, 'Strict', { policy: { mode: 'ENFORCE' } })).toThrow(gone);
    expect(() => new Agent(p, 'A', { firewallPolicy: 'Strict' } as never)).toThrow(gone);
    expect(() => new Agent(p, 'B', { firewall: { policy: { mode: 'ENFORCE' } } as never })).toThrow(gone);
    expect(() => new Agent(p, 'C', { firewall: 'Strict' as never })).toThrow(gone);
    expect(() => yaml({}, { firewallPolicies: [{ logicalId: 'f', agent: 'A', setting: {} }] })).toThrow(gone);
    expect(yaml({}, { firewallPolicies: [] })).toBeTruthy();
  });

  it('the old names on a tool, and the switch on a phone number', () => {
    const p = new Project({ name: 'x' });
    expect(() => new Tool(p, 'Pay', { authGate: { enabled: true, methods: ['TOTP'], freshnessMinutes: 5 } as never })).toThrow(
      'Tool Pay has settings with their old names: authGate.enabled is now authGate.status, authGate.freshnessMinutes is now authGate.verifiedForMinutes, the method TOTP is now AUTHENTICATOR_CODE.',
    );
    expect(() => new PhoneNumber(p, 'Line', { number: '+12065550100', routing: { externalAgent: { url: 'wss://a.example.test', mode: 'TEXT', firewall: true } as never } })).toThrow(/firewall is gone. Set firewallId instead/);
  });
});

describe('external agents', () => {
  it('give their firewallId to tools, apps and phone numbers as a reference', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'index.html'), '<script>window.firewallId = "{{ref:VoiceBot}}"</script>');
    const p = new Project({ name: 'x' });
    const bot = new ExternalAgent(p, 'VoiceBot');
    expect(bot.firewallId).toBe('{{ref:VoiceBot}}');
    new Tool(p, 'Who', { tool: { toolConfig: { toolType: 'AUTESSA_SCRIPT', config: { script: `response.setResponse("${bot.firewallId}")` } } } });
    new App(p, 'Portal', { dir: '.' });
    new PhoneNumber(p, 'Line', { number: '+12065550100', routing: { externalAgent: { url: 'wss://a.example.test', mode: 'TEXT', firewallId: bot } } });
    const m = manifest(p, dir);
    expect(m.resources.phoneNumbers[0].routing.externalAgent.firewallId).toBe('{{ref:VoiceBot}}');
    expect(m.resourceDependencies).toEqual({ Line: ['VoiceBot'] });
    expect(m.resources.externalAgents).toEqual([{ logicalId: 'VoiceBot', name: 'VoiceBot', firewall: {} }]);
  });

  it('a finished deploy says which firewallId it got, and what the preview could not warn about', () => {
    const changes = [
      { logicalId: 'VoiceBot', kind: 'externalAgents', action: 'CREATE' as const, outputs: { firewallId: 'fw_1' }, warnings: ['Only recording.', 'Nothing received yet.'] },
      { logicalId: 'Pay', kind: 'tools', action: 'NOOP' as const },
    ];
    expect(renderOutcome({ changes }, { warnings: ['External agent "VoiceBot": Only recording.'] })).toEqual(['VoiceBot: firewallId fw_1', 'warning: VoiceBot: Nothing received yet.']);
    expect(renderOutcome({ changes: [changes[1]!] })).toEqual([]);
    expect(renderOutcome({})).toEqual([]);
  });

  it('a Multi-Agent uses the configs of its agents, so it has none', () => {
    expect(() => yaml({ agents: [{ logicalId: 'A' }], managers: [{ logicalId: 'Desk', agentRefs: ['A'], firewall: {} }] })).toThrow('Multi-Agent "Desk" can\'t have a firewall. A Multi-Agent uses the firewall configs of its agents.');
  });
});

describe('a project that says nothing about the firewall', () => {
  it('has nothing about it in its manifest', () => {
    const p = new Project({ name: 'x' });
    const t = new Tool(p, 'T', { tool: { toolConfig: { toolType: 'API_CALL', config: {} } } });
    new Agent(p, 'A', { instructions: 'Help.', tools: [t] });
    expect(manifest(p).resources).toEqual({
      tools: [{ logicalId: 'T', tool: { name: 'T', toolConfig: { toolType: 'API_CALL', config: {} } } }],
      agents: [{ logicalId: 'A', agent: { name: 'A', agentInstructions: 'Help.', agentType: 'SIMPLE', tools: [{ toolId: 'T' }] }, toolRefs: ['T'] }],
    });
  });
});

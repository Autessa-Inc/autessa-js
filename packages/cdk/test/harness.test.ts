import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { beforeDeploy, createHarness, runCli, runTests, startDev, type CliIo, type Harness } from '../src/internal';
import { checkManifest, MAX_RESOURCES, mismatch, parseDuration, triggerMatches, urlMatches } from '../src/harness/core';

const FIXTURE = join(__dirname, 'fixtures', 'harness-conformance');
let dir: string;

function project(): string {
  const d = mkdtempSync(join(tmpdir(), 'autessa-harness-'));
  cpSync(FIXTURE, d, { recursive: true });
  return d;
}

const ANA = { role: 'Customer', user: { email: 'ana@example.test' } };

describe('harness', () => {
  let h: Harness;
  beforeAll(async () => {
    dir = project();
    h = await createHarness({ projectDir: dir });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function fresh(): void {
    h.reset();
    h.table('Orders').seed(
      { orderId: 'A1', ownerEmail: 'ana@example.test', total: 12.5, cardToken: 'tok-4111', state: 'OPEN' },
      { orderId: 'B2', ownerEmail: 'ben@example.test', total: 30, cardToken: 'tok-5555', state: 'OPEN' },
    );
    h.snapshot();
  }

  it('passes the shared conformance file', async () => {
    const run = await runTests({ projectDir: dir });
    expect(run.report).toContain('0 failed');
    expect(run.passed).toBe(true);
  });

  it('seeds typed rows and refuses bad ones', () => {
    fresh();
    expect(h.table('Orders').count()).toBe(2);
    expect(() => h.table('Orders').seed({ orderId: 'C', nope: 1 })).toThrow(/nope/);
    expect(() => h.table('Orders').seed({ orderId: 'C', total: 'lots' })).toThrow(/number/);
    expect(() => h.table('Orders').seed({ orderId: 'C', state: 'LOST' })).toThrow(/OPEN, SHIPPED/);
    expect(() => h.table('Orders').seed({ total: 1 })).toThrow(/required/);
    expect(() => h.table('Nope')).toThrow(/Tables: Orders/);
  });

  it('masks by strategy and hides other people\'s rows', () => {
    fresh();
    const mine = h.run('GetOrder', { orderId: 'A1' }, { as: ANA });
    expect(mine.json.found).toBe(true);
    expect(mine.json.cells.cardToken.textValue).toContain('masked');
    expect(mine.json.cells.total.floatValue).toBeUndefined();
    expect(h.run('GetOrder', { orderId: 'B2' }, { as: ANA }).json.found).toBe(false);
  });

  it('refuses an unknown role by name', () => {
    fresh();
    expect(() => h.run('GetOrder', { orderId: 'A1' }, { as: 'Ghost' })).toThrow(/Roles: Customer, Viewer/);
  });

  it('records calls, and a function can answer a stub', () => {
    fresh();
    h.llm((r: { user: string }) => `heard ${r.user}`).agent('fine');
    const r = h.run('Ask', { question: 'ping' });
    expect(r.json.llm).toBe('heard ping');
    expect(h.calls('llm')).toHaveLength(1);
    expect(h.calls('agent')[0]).toMatchObject({ agent: 'Helper', by: 'Ask' });
  });

  it('the newest stub wins, and `times` uses one up', () => {
    fresh();
    h.llm('old').stub('llm', 'once', undefined, 1).agent('x');
    expect(h.run('Ask', { question: 'a' }).json.llm).toBe('once');
    expect(h.run('Ask', { question: 'a' }).json.llm).toBe('old');
  });

  it('keeps secret values out of records and logs', () => {
    fresh();
    h.http({ url: 'https://carrier.example/*' }, (r: { sentHeaders: { Authorization: string } }) => ({ status: 200, body: { echoed: r.sentHeaders.Authorization } }));
    const r = h.run('Notify', { orderId: 'A1' });
    expect(r.response).toContain('[redacted secret]');
    expect(JSON.stringify(r.calls)).not.toContain('synthetic-token-1234');
    expect(r.response).not.toContain('synthetic-token-1234');
  });

  it('never reaches the network: unstubbed http is an IO_ERROR envelope', () => {
    fresh();
    const r = h.run('Notify', { orderId: 'A1' });
    expect(r.ok).toBe(false);
    expect(r.unstubbed[0]).toContain('carrier.example');
  });

  it('moves the fake clock, and sleeping costs no real time', () => {
    fresh();
    h.clock.set('2030-01-01T00:00:00Z');
    h.clock.advance('1d');
    const started = Date.now();
    expect(h.run('Clock').json.before).toBe('2030-01-02T00:00');
    expect(Date.now() - started).toBeLessThan(900);
    expect(h.clock.now() > '2030-01-02T00:00:01').toBe(true);
  });

  it('reports changes since the snapshot', () => {
    fresh();
    h.run('SaveNote', { rowId: 1, note: 'x' });
    expect(h.changes()['Orders']!.updated[0]).toMatchObject({ id: 1, after: { note: 'x' } });
    h.snapshot();
    expect(h.changes()).toEqual({});
  });

  it('nested tools inherit the caller\'s variables', async () => {
    const d = project();
    writeFileSync(join(d, 'tools', 'throws.as'), `response.setResponse(tools.invokeById('{{ref:Surface}}'));`);
    writeFileSync(join(d, 'tools', 'surface.as'), `response.setResponse(JSON.stringify({ got: variables.get('marker') }));`);
    const x = await createHarness({ projectDir: d });
    expect(x.run('Throws', { marker: 'm' }).json.got).toBe('m');
    rmSync(d, { recursive: true, force: true });
  });
});

describe('the sandbox', () => {
  async function run(source: string, timeLimitSeconds?: number) {
    const d = project();
    writeFileSync(join(d, 'tools', 'throws.as'), source);
    const x = await createHarness({ projectDir: d, ...(timeLimitSeconds ? { timeLimitSeconds } : {}) });
    const r = x.run('Throws');
    rmSync(d, { recursive: true, force: true });
    return r;
  }

  it('stops a runaway script at the time limit', async () => {
    const r = await run('while (true) {}', 1);
    expect(r.errorCategory).toBe('SCRIPT_TIMEOUT');
    expect(r.error).toBe('Script exceeded its wall-clock time limit of 1 second and was aborted.');
  });

  it('stops a script that sleeps past the limit', async () => {
    const r = await run('waitUtils.sleep(5000); response.setResponse("late");', 1);
    expect(r.errorCategory).toBe('SCRIPT_TIMEOUT');
  });

  it('has no way out to Node', async () => {
    const r = await run(`
      const f = console.log.constructor;
      let got = 'none';
      try { got = f('return typeof process')(); } catch (e) { got = 'threw'; }
      let viaThis = typeof this.process;
      response.setResponse(JSON.stringify({ got, viaThis, req: typeof require, fs: typeof fs }));`);
    expect(r.json).toEqual({ got: 'undefined', viaThis: 'undefined', req: 'undefined', fs: 'undefined' });
  });

  it('reports a syntax error without running', async () => {
    const r = await run('const = ;');
    expect(r.errorCategory).toBe('JS_SYNTAX_ERROR');
  });

  it('top-level await is a syntax error', async () => {
    const r = await run('await 1;');
    expect(r.errorCategory).toBe('JS_SYNTAX_ERROR');
  });

  it('tools.invoke does not exist, as on the platform', async () => {
    const r = await run(`tools.invoke('x');`);
    expect(r.errorCategory).toBe('JS_TYPE_ERROR');
  });

  it('a private address is blocked', async () => {
    const r = await run(`response.setResponse(api.get(JSON.stringify({ endpoint: 'http://169.254.169.254/latest' })));`);
    expect(r.json.errorCode).toBe('SSRF_BLOCKED');
  });

  it('a secret goes only over https', async () => {
    const r = await run(`const k = secrets.ref('carrier-token'); response.setResponse(api.get(JSON.stringify({ endpoint: 'http://x.example/', headers: { a: k } })));`);
    expect(r.json.errorCode).toBe('SECRET_HOST_NOT_ALLOWED');
  });

  it('an undeclared secret is refused', async () => {
    const r = await run(`secrets.ref('other');`);
    expect(r.error).toContain('SECRET_USE_DENIED');
  });

  it('setResponse with an object keeps it as JSON', async () => {
    const r = await run('response.setResponse({ a: { b: 1 } });');
    expect(r.json).toEqual({ a: { b: 1 } });
  });
});

describe('table triggers', () => {
  it('match on event and column filters', () => {
    const when = { event: 'INSERT', columnFilters: [{ columnName: 'kind', operator: 'EQUALS', compareValue: { textValue: 'PAY' } }] };
    expect(triggerMatches(when, 'INSERT', { kind: 'PAY' }, null)).toBe(true);
    expect(triggerMatches(when, 'INSERT', { kind: 'LINK' }, null)).toBe(false);
    expect(triggerMatches(when, 'UPDATE', { kind: 'PAY' }, {})).toBe(false);
  });
});

describe('matchers', () => {
  it('subset, list and operators', () => {
    expect(mismatch({ a: 1 }, { a: 1, b: 2 }, 'x')).toBeNull();
    expect(mismatch({ a: 2 }, { a: 1 }, 'x')).toContain('x.a');
    expect(mismatch([1], [1, 2], 'x')).toContain('1 items');
    expect(mismatch({ $contains: 'b' }, 'abc', 'x')).toBeNull();
    expect(mismatch({ $matches: '^a' }, 'abc', 'x')).toBeNull();
    expect(mismatch({ $gte: 2 }, 1, 'x')).toContain('at least');
    expect(mismatch({ $absent: true }, null, 'x')).toBeNull();
    expect(mismatch({ $any: true }, 1, 'x')).toBeNull();
  });
  it('durations and urls', () => {
    expect(parseDuration('2h')).toBe(7_200_000);
    expect(() => parseDuration('soon')).toThrow(/duration/);
    expect(urlMatches('https://a.example/*', 'https://a.example/x?y')).toBe(true);
    expect(urlMatches('https://a.example/x', 'https://a.example/x?y=1')).toBe(true);
    expect(urlMatches('https://a.example/x', 'https://a.example/xy')).toBe(false);
  });
});

describe('case files', () => {
  it('refuses a typo instead of passing silently', async () => {
    const d = project();
    writeFileSync(join(d, 'tests', 'typo.test.yaml'), 'cases:\n  - name: t\n    run: Surface\n    expct: { ok: false }\n');
    const r = await runTests({ projectDir: d, only: 't' });
    expect(r.passed).toBe(false);
    expect(r.report).toContain('unknown key "expct"');
    rmSync(d, { recursive: true, force: true });
  });
  it('shows what failed', async () => {
    const d = project();
    writeFileSync(join(d, 'tests', 'no.test.yaml'), 'cases:\n  - name: wrong\n    run: Clock\n    expect: { response: { year: 1999 } }\n');
    const r = await runTests({ projectDir: d, only: 'wrong' });
    expect(r.report).toContain('response.year: expected 1999');
    rmSync(d, { recursive: true, force: true });
  });
});

describe('before deploy', () => {
  const base = (): any => ({
    schemaVersion: 2,
    resources: {
      tables: [{ logicalId: 'T', schema: { tableName: 'T', columnDefinitions: [{ columnName: 'a', columnType: 'SHORT_TEXT' }] } }],
      tools: [{ logicalId: 'X', source: { path: 'x.as', hash: 'h' } }],
    },
  });
  const check = (m: any, source = 'response.setResponse("1");', extra: object = {}) =>
    checkManifest({ manifest: m, sources: { h: source }, localSecrets: [], parse: () => '', ...extra });
  const codes = (r: { errors: Array<{ code: string }> }) => r.errors.map((e) => e.code);

  it('a clean project passes', () => expect(check(base()).errors).toEqual([]));
  it('bad references', () => expect(codes(check(base(), `tools.invokeById('{{ref:Nope}}'); response.setResponse('')`))).toContain('BAD_REFERENCE'));
  it('undeclared table', () => {
    const m = base();
    m.resources.tools.push({ logicalId: 'Y', tool: { toolConfig: { toolType: 'AUTESSADB_INSERT', config: { tableId: 'Ghost' } } } });
    expect(codes(check(m))).toContain('UNDECLARED_TABLE');
  });
  it('seedData', () => {
    const m = base();
    m.resources.tables[0].seedData = [{ a: 1 }];
    expect(codes(check(m))).toContain('SEED_DATA');
  });
  it('tool count against the limit', () => {
    expect(codes(check(base(), undefined, { maxTools: 0 }))).toContain('TOOL_LIMIT');
    expect(check(base(), undefined, { maxTools: 1 }).warnings.map((w) => w.code)).toContain('TOOL_LIMIT');
  });
  it('resource count: exactly at the limit passes, one over is refused', () => {
    const withTotal = (total: number) => {
      const m = base();
      const others = Object.entries(m.resources).reduce((n, [k, v]) => n + (k === 'tools' ? 0 : (v as unknown[]).length), 0);
      m.resources.tools = Array.from({ length: total - others }, (_, i) => ({ logicalId: `t${i}`, tool: { toolConfig: { toolType: 'SEND_SMS' } } }));
      return check(m, undefined, { maxTools: 9999 });
    };
    expect(MAX_RESOURCES).toBe(1500);
    expect(codes(withTotal(MAX_RESOURCES))).not.toContain('TOO_MANY_RESOURCES');
    const over = withTotal(MAX_RESOURCES + 1).errors.find((e) => e.code === 'TOO_MANY_RESOURCES');
    expect(over?.message).toBe('A project can have at most 1500 resources; this one has 1501. Combine some, or split the project into two.');
  });
  it('missing secrets', () => {
    expect(codes(check(base(), `secrets.ref('x'); response.setResponse('')`))).toContain('MISSING_SECRET');
    const m = base();
    m.resources.secretRefs = [{ logicalId: 'S', name: 'x' }];
    expect(codes(check(m, undefined, { localSecrets: [] }))).toContain('MISSING_SECRET');
    expect(check(m, undefined, { localSecrets: null }).errors).toEqual([]);
    expect(check(m, undefined, { localSecrets: null }).warnings.map((w) => w.code)).toContain('NO_LOCAL_SECRET');
  });
  it('helpers that do not exist', () => {
    expect(codes(check(base(), `tools.invoke('a'); response.setResponse('')`))).toContain('UNKNOWN_HELPER');
    expect(codes(check(base(), `fetch('a'); response.setResponse('')`))).toContain('SANDBOX');
  });
  it('a comment is not a call', () => expect(check(base(), `// fetch('a')\nresponse.setResponse('')`).errors).toEqual([]));
  it('require is the missing global only when called as the global', () => {
    for (const src of [`require('x')`, `const a = require ('x')`, `foo(require('x'))`, `globalThis.require('x')`, `globalThis['require']('x')`, `fetch('a')`, `globalThis.fetch('a')`]) {
      expect(codes(check(base(), `${src}; response.setResponse('')`)), src).toContain('SANDBOX');
    }
    // Some other object's method of the same name is not the global.
    for (const src of [`x.require('y')`, `x?.require('y')`, `x['require']('y')`, `x["require"]('y')`, `loader.require ('y')`, `myrequire('y')`, `$require('y')`, `client.fetch('a')`, `timers.setTimeout(1)`]) {
      expect(codes(check(base(), `var x = {}, loader = x, client = x, timers = x; ${src}; response.setResponse('')`)), src).not.toContain('SANDBOX');
    }
  });
  it('syntax', () => expect(codes(check(base(), undefined, { parse: () => 'SyntaxError: x' }))).toContain('SCRIPT_SYNTAX'));
  it('required variables', () => {
    const m = base();
    m.variables = { a: { required: true } };
    expect(codes(check(m, undefined, { variables: {} }))).toContain('MISSING_VARIABLE');
  });
  it('permissions name real things', () => {
    const m = base();
    m.permissions = { roles: [{ logicalId: 'R', name: 'r', tablePolicies: [{ table: 'T', columnRules: [{ columnName: 'zz' }], rowPredicate: { nonsense: 1 } }] }], grants: [{ resource: 'Ghost', level: 'VIEW' }] };
    expect(codes(check(m))).toEqual(expect.arrayContaining(['BAD_COLUMN', 'BAD_PREDICATE', 'BAD_REFERENCE']));
  });
  it('runs on a real project, offline', async () => {
    const d = project();
    const r = await beforeDeploy({ projectDir: d });
    expect(r.errors).toEqual([]);
    expect(r.report).toContain('Ready to deploy');
    rmSync(d, { recursive: true, force: true });
  });
});

describe('autessa.* names: only what the runtime has', () => {
  // The corrected sample tools (autessa-cdk-sample) and the names they used to have.
  const RIGHT = `
    const app = autessa.app.get({ appId: 'a' });
    const method = 'status';
    const d = autessa.app.domains[method]({ appId: 'a', domain: 'x.example' });
    const s = autessa.app.domains.add({ appId: 'a', domain: 'x.example' });
    const g = autessa.connectors.gmail.all({});
    const gl = autessa.connectors.gmail.viewAvailableLabels({ connectorId: 'c' });
    const o = autessa.connectors.outlook.listFolders({ connectorId: 'c' });
    const og = autessa.connectors.outlook.get({ connectorId: 'c' });
    const note = "autessa.apps.get( in a string is not a call"; // nor autessa.nope.x() in a comment
    response.setResponse(JSON.stringify({ ok: app.ok }));`;
  const WRONG: Array<[string, string]> = [
    ['apps.get', 'app.get'],
    ['apps.domains.add', 'app.domains.add'],
    ['gmail.connectors.all', 'connectors.gmail.all'],
    ['gmail.connectors.viewAvailableLabels', 'connectors.gmail.viewAvailableLabels'],
    ['outlook.connectors.listFolders', 'connectors.outlook.listFolders'],
    ['outlook.connectors.get', 'connectors.outlook.get'],
  ];

  it('the runner refuses a call the runtime does not have, and names the closest one', async () => {
    const d = project();
    writeFileSync(join(d, 'tools', 'throws.as'), `const r = autessa.apps.get({ appId: 'a' }); response.setResponse('ran');`);
    const x = await createHarness({ projectDir: d });
    const r = x.run('Throws');
    expect(r.error).toContain("autessa.apps.get isn't available in Autessa scripts. Did you mean autessa.app.get?");
    expect(x.calls('sdk')).toEqual([]);
    writeFileSync(join(d, 'tools', 'throws.as'), `const r = autessa.app.get({ appId: 'a' }); response.setResponse(JSON.stringify(r));`);
    const y = await createHarness({ projectDir: d });
    y.sdk('app.get', { app: { appId: 'a' } });
    expect(y.run('Throws').json).toMatchObject({ ok: true, data: { app: { appId: 'a' } } });
    rmSync(d, { recursive: true, force: true });
  });

  it('table calls answer on the runtime names (autessadb.query.*), not autessadb.insert', async () => {
    const d = project();
    writeFileSync(join(d, 'tools', 'throws.as'), `const r = autessa.autessadb.getData({ tableId: '{{ref:Orders}}' }); response.setResponse('ran');`);
    const x = await createHarness({ projectDir: d });
    expect(x.run('Throws').error).toContain('Did you mean autessa.autessadb.query.getData?');
    writeFileSync(join(d, 'tools', 'throws.as'), `const r = autessa.autessadb.query.getData({ tableId: '{{ref:Orders}}' }); response.setResponse(JSON.stringify({ ok: r.ok, n: r.data.rows.length }));`);
    const y = await createHarness({ projectDir: d });
    y.table('Orders').seed({ orderId: 'A1', ownerEmail: 'ana@example.test', total: 1, state: 'OPEN' });
    expect(y.run('Throws').json).toEqual({ ok: true, n: 1 });
    rmSync(d, { recursive: true, force: true });
  });

  it('test --before-deploy reports every unknown name with a suggestion; the corrected names pass', () => {
    const m = { schemaVersion: 2, resources: { tools: [{ logicalId: 'X', source: { path: 'x.as', hash: 'h' } }] } };
    const check = (source: string) => checkManifest({ manifest: m, sources: { h: source }, localSecrets: [], parse: () => '' });
    expect(check(RIGHT).errors).toEqual([]);
    const wrong = WRONG.map(([w], i) => `const r${i} = autessa.${w}({});`).join('\n') + `\nconst k = 'add';\nautessa.apps.domains[k]({});\nresponse.setResponse('');`;
    const r = check(wrong);
    expect(r.errors.map((e) => e.code)).toEqual(Array(WRONG.length + 1).fill('UNKNOWN_SDK_METHOD'));
    WRONG.forEach(([w, right], i) => expect(r.errors[i]!.message).toBe(`Tool "X" (x.as, line ${i + 1}): autessa.${w} isn't available in Autessa scripts. Did you mean autessa.${right}?`));
    expect(r.errors[WRONG.length]!.message).toContain('autessa.apps.domains is not a namespace. Did you mean autessa.app.domains?');
  });

  it('test --before-deploy exits 7 on an unknown name', async () => {
    const d = project();
    writeFileSync(join(d, 'tools', 'throws.as'), `const r = autessa.apps.get({ appId: 'a' }); response.setResponse('');`);
    const out = io(d);
    expect(await runCli(['test', '--before-deploy'], out)).toBe(7);
    expect(out.text()).toContain('Did you mean autessa.app.get?');
    rmSync(d, { recursive: true, force: true });
  });

  it('a stub for a name the runtime does not have is refused, in case files and in code', async () => {
    const d = project();
    const x = await createHarness({ projectDir: d });
    expect(() => x.sdk('apps.get', {})).toThrow("An sdk stub names autessa.apps.get, which isn't available in Autessa scripts, so a test using it can't pass in Autessa. Did you mean autessa.app.get?");
    expect(() => x.stub('sdk', {}, { path: 'gmail.connectors.all' })).toThrow('Did you mean autessa.connectors.gmail.all?');
    expect(() => x.sdk('autessa.app.get', {})).toThrow('without "autessa."');
    x.sdk('app.get', {}).sdk('connectors.outlook.listFolders', {}).sdk('poweruser.tools.update', {});
    writeFileSync(join(d, 'tests', 'stub.test.yaml'), 'cases:\n  - name: stubbed\n    run: Surface\n    stubs:\n      sdk: { apps.get: { app: {} } }\n    expect: { ok: true }\n');
    const r = await runTests({ projectDir: d, only: 'stubbed' });
    expect(r.passed).toBe(false);
    expect(r.report).toContain('case "stubbed" stubs: An sdk stub names autessa.apps.get');
    rmSync(d, { recursive: true, force: true });
  });
});

function io(cwd: string): CliIo & { text: () => string } {
  const lines: string[] = [];
  return { out: (s) => lines.push(s), err: (s) => lines.push(s), isTTY: false, env: {}, cwd, text: () => lines.join('\n') };
}

describe('the CLI', () => {
  it('test exits 0 when the cases pass, 1 when one fails', async () => {
    const d = project();
    expect(await runCli(['test'], io(d))).toBe(0);
    writeFileSync(join(d, 'tests', 'no.test.yaml'), 'cases:\n  - name: wrong\n    run: Clock\n    expect: { response: { year: 1999 } }\n');
    expect(await runCli(['test'], io(d))).toBe(1);
    rmSync(d, { recursive: true, force: true });
  });
  it('test --before-deploy exits 7 on a problem, and deploy stops there', async () => {
    const d = project();
    writeFileSync(join(d, 'tools', 'throws.as'), `tools.invokeById('{{ref:Ghost}}');`);
    const out = io(d);
    // A bad reference fails the build itself, which is an error before anything else runs.
    expect(await runCli(['test', '--before-deploy'], out)).toBe(1);
    expect(out.text()).toContain('Ghost');
    writeFileSync(join(d, 'tools', 'throws.as'), `tools.invoke('x');`);
    const out2 = io(d);
    expect(await runCli(['test', '--before-deploy'], out2)).toBe(7);
    expect(out2.text()).toContain('tools.invoke');
    const fetchNever: typeof fetch = () => {
      throw new Error('deploy reached the network');
    };
    writeFileSync(join(d, 'autessa.stages.yaml'), 'stages:\n  - { name: dev, tenant: t, deployKeyEnv: K }\n');
    expect(await runCli(['deploy', '--stage', 'dev'], { ...io(d), env: { K: 'k' }, fetch: fetchNever })).toBe(7);
    rmSync(d, { recursive: true, force: true });
  });
});

describe('autessa-cdk dev', () => {
  it('serves an app with a picker, and tools run as the picked person', async () => {
    const d = project();
    const yaml = await import('node:fs').then((fs) => fs.readFileSync(join(d, 'autessa.yaml'), 'utf8'));
    writeFileSync(join(d, 'autessa.yaml'), yaml.replace(/permissions:\r?\n/, 'apps:\n  - { logicalId: Portal, name: Portal, dir: web }\npermissions:\n'));
    cpSync(join(d, 'tests'), join(d, 'web'), { recursive: true });
    writeFileSync(join(d, 'web', 'index.html'), '<html><head><title>x</title></head><body>hello</body></html>');
    writeFileSync(join(d, 'autessa.dev.yaml'), [
      'seed:',
      '  Orders:',
      '    - { orderId: A1, ownerEmail: ana@example.test, cardToken: tok-4111 }',
      'actors:',
      '  - { id: owner, label: Owner, as: null }',
      '  - { id: ben, label: Ben, as: { role: Customer, user: { email: ben@example.test } } }',
    ].join('\n'));
    const server = await startDev({ projectDir: d, port: 5499, env: {} });
    try {
      const base = server.apps[0]!.url;
      const page = await (await fetch(`${base}some/route`)).text();
      expect(page).toContain('autessa-dev-bar');
      // The bar sits in a shadow root (app CSS can't restyle it) and can be dragged or moved with the arrow keys.
      expect(page).toContain('attachShadow');
      expect(page).toContain('Move the preview bar');
      expect(page).toContain('autessa-dev-bar-position');
      expect(page).toContain('hello');
      const id = server.harness.backend.tool('GetOrder').id;
      const call = async () => JSON.parse(((await (await fetch(`${base}clients/tool/execute`, { method: 'POST', body: JSON.stringify({ toolId: id, variables: { orderId: 'A1' } }) })).json()) as { result: string }).result);
      expect((await call()).found).toBe(true);
      await fetch(`${base}__autessa/actor`, { method: 'POST', body: JSON.stringify({ id: 'ben' }) });
      expect((await call()).found).toBe(false);
      expect((await fetch(`${base}..%2f..%2fautessa.yaml`)).status).not.toBe(500);
    } finally {
      await server.close();
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('serves apps listed under resources.customApps, as build takes them', async () => {
    const d = mkdtempSync(join(tmpdir(), 'autessa-dev-'));
    mkdirSync(join(d, 'web'));
    writeFileSync(join(d, 'web', 'index.html'), '<html><head></head><body>old place</body></html>');
    writeFileSync(join(d, 'autessa.yaml'), 'metadata: { name: desk }\nresources:\n  customApps:\n    - { logicalId: Web, name: Web, dir: web }\n');
    const server = await startDev({ projectDir: d, port: 5497 });
    try {
      expect(server.apps.map((a) => a.logicalId)).toEqual(['Web']);
      expect(await (await fetch(server.apps[0]!.url)).text()).toContain('old place');
    } finally {
      await server.close();
      rmSync(d, { recursive: true, force: true });
    }
  });
});

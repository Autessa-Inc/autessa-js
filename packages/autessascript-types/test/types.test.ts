import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

function check(file: string): string[] {
  const program = ts.createProgram([file], {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    strict: true,
    target: ts.ScriptTarget.ES2022,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
    types: [],
  });
  return ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
}

// Each check runs the TypeScript compiler, which can take well over 5 s on a busy machine.
describe('AutessaScript editor types', { timeout: 60_000 }, () => {
  it('accept a valid script (SDK envelope, helpers, variables)', () => {
    expect(check(fixture('good.js'))).toEqual([]);
  });

  it('catch typos, wrong argument types and missing arguments', () => {
    const errs = check(fixture('bad.js')).join('\n');
    expect(errs).toMatch(/getDta/);
    expect(errs).toMatch(/Property 'apps' does not exist/);
    expect(errs).toMatch(/Property 'gmail' does not exist/);
    expect(errs).toMatch(/arithmetic operation/);
    expect(errs).toMatch(/Expected 1 arguments/);
  });

  it('type bank.* and payments.* as a normal connector (no link or token methods, no scopes; authNumbers needs the account)', () => {
    const errs = check(fixture('bad.js')).join('\n');
    expect(errs).toMatch(/Property 'linkToken' does not exist/);
    expect(errs).toMatch(/Expected 2 arguments, but got 1/);
    const dts = readFileSync(fileURLToPath(new URL('../index.d.ts', import.meta.url)), 'utf8');
    expect(dts).toMatch(/declare const bank: \{/);
    expect(dts).toMatch(/declare const payments: \{/);
    expect(dts).toMatch(/SENSITIVE: full account and routing numbers/);
    expect(dts).toMatch(/same access as `connector.getAuth`/);
    // No scopes, grants or tool-only rules: access is the connector's sharing.
    const types = dts.slice(dts.indexOf('type BankResult<T>'), dts.indexOf('interface PaymentTransfer {'));
    const helpers = dts.slice(dts.indexOf('The bank connections this script may use'), dts.indexOf('/** Secrets by name.'));
    expect(types.length).toBeGreaterThan(100);
    expect(helpers).toMatch(/declare const payments: \{/);
    for (const gone of ['TOOL-ONLY', 'BankScope', 'missingScope', 'ACCOUNTS_READ', 'AUTH_NUMBERS', 'granted', 'Admin']) {
      expect(types + helpers, gone).not.toContain(gone);
    }
  });

  it('type the notify, metrics, queues, files and buckets helpers', () => {
    const errs = check(fixture('bad.js')).join('\n');
    expect(errs).toMatch(/Property 'post' does not exist/);
    expect(errs).toMatch(/Expected 1-3 arguments, but got 0/);
    expect(errs).toMatch(/Expected 1-2 arguments, but got 0/);
    const dts = readFileSync(fileURLToPath(new URL('../index.d.ts', import.meta.url)), 'utf8');
    for (const helper of ['notify', 'metrics', 'queues', 'files', 'buckets']) expect(dts).toContain(`declare const ${helper}: {`);
  });

  it('declare exactly the autessa.* methods scripts have at runtime (the CDK vendored list)', () => {
    const runtime = JSON.parse(readFileSync(fileURLToPath(new URL('../../cdk/src/harness/core/sdk-methods.json', import.meta.url)), 'utf8'));
    const dts = fileURLToPath(new URL('../index.d.ts', import.meta.url));
    const program = ts.createProgram([dts], { noEmit: true, types: [] });
    const checker = program.getTypeChecker();
    const source = program.getSourceFile(dts)!;
    const sdk = checker.getSymbolsInScope(source, ts.SymbolFlags.Variable).find((s) => s.name === 'autessa')!;
    const declared: string[] = [];
    const walk = (type: ts.Type, path: string[]): void => {
      if (path.length && type.getCallSignatures().length) declared.push(path.join('.'));
      for (const p of type.getProperties()) walk(checker.getTypeOfSymbolAtLocation(p, source), [...path, p.name]);
    };
    walk(checker.getTypeOfSymbolAtLocation(sdk, source), []);
    expect(declared.sort()).toEqual(runtime.methods);
    expect(declared.length).toBe(runtime.count);
  });
});

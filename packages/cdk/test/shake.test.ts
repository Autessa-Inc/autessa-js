// Per-tool dead-code elimination: what a composed script keeps and what it drops.
import { describe, expect, it } from 'vitest';
import { shake, shakeScript, type ShakeInfo } from '../src/index';
import { setStrictShake } from '../src/shake';

const run = (lib: string, own: string, header = 'const TOOL = { name: "t" };'): { out: string; info: ShakeInfo } => {
  const info: ShakeInfo = { whole: new Map(), partial: new Map(), removed: [] };
  const out = shake([{ text: header, root: true }, { text: lib, root: false, key: `lib/test-${Math.random()}.as` }, { text: own, root: true }], info);
  return { out, info };
};
/** Runs the script and returns what main() was given back. */
const exec = (script: string): unknown => new Function(`let __r; function main(f) { __r = f(); }\n${script}\nreturn __r;`)();

describe('shake', () => {
  it('drops unused top-level functions, consts and classes; keeps used ones and what they use', () => {
    const { out, info } = run(
      'function used() { return helper() + 1; }\nfunction helper() { return K; }\nconst K = 41;\nfunction unused() { return other(); }\nfunction other() { return 0; }\nconst UNUSED = [1, 2];\nclass Gone extends Error {}',
      'main(function () { return used(); });',
    );
    expect(out).toMatch(/function used/);
    expect(out).toMatch(/function helper/);
    expect(out).toMatch(/const K = 41/);
    expect(out).not.toMatch(/unused|other|UNUSED|Gone/);
    expect(info.removed.sort()).toEqual(['Gone', 'UNUSED', 'other', 'unused']);
    expect(exec(out)).toBe(42);
  });

  it('keeps the namespace members used through Name.member and drops the rest', () => {
    const { out, info } = run(
      'const Db = {\n  get(id) { return "row " + id; },\n  put(row) { return gone(row); },\n  LIMIT: 5,\n};\nfunction gone() { return 1; }',
      'main(function () { return Db.get(Db.LIMIT); });',
    );
    expect(out).toMatch(/get\(id\)/);
    expect(out).toMatch(/LIMIT: 5/);
    expect(out).not.toMatch(/put\(row\)|function gone/);
    expect(info.partial.get('Db')?.sort()).toEqual(['LIMIT', 'get']);
    expect(exec(out)).toBe('row 5');
  });

  it('keeps members reached through other kept members, by Name.member or this.member', () => {
    const { out } = run(
      'const A = {\n  top() { return this.mid() + B.leaf(); },\n  mid() { return A.low(); },\n  low() { return 1; },\n  spare() { return 9; },\n};\nconst B = { leaf() { return 10; }, extra() { return 0; } };',
      'main(function () { return A.top(); });',
    );
    expect(out).toMatch(/mid\(\)/);
    expect(out).toMatch(/low\(\)/);
    expect(out).toMatch(/leaf\(\)/);
    expect(out).not.toMatch(/spare|extra/);
    expect(exec(out)).toBe(11);
  });

  it('keeps a namespace whole when it is used in a way that cannot be traced', () => {
    for (const use of ['Ops[pick]()', 'Object.keys(Ops).length', 'pass(Ops)', '({ ...Ops }).a()', 'Ops.a.call(Ops) && Ops']) {
      const { out, info } = run('const Ops = { a() { return 1; }, b() { return 2; } };\nfunction pass(o) { return o.b(); }', `const pick = "b";\nmain(function () { return ${use}; });`);
      expect(out, use).toMatch(/b\(\) \{ return 2; \}/);
      expect(info.whole.has('Ops'), use).toBe(true);
      exec(out);
    }
    // `this` used as a value inside a kept member keeps the whole object too.
    const { out } = run('const Self = { a() { return Object.keys(this).length; }, b() { return 2; } };', 'main(function () { return Self.a(); });');
    expect(out).toMatch(/b\(\) \{ return 2; \}/);
    expect(exec(out)).toBe(2);
  });

  it('keeps top-level statements that are not declarations, with everything they use', () => {
    const { out } = run(
      'const Privacy = { label() { return "p"; }, other() { return 0; } };\nPrivacy.marks = function (k) { return mark(k); };\nfunction mark(k) { return "m" + k; }\nlet counter = 0;\ncounter += start();\nfunction start() { return 3; }\n(function () { counter++; })();',
      'main(function () { return Privacy.marks(counter); });',
    );
    expect(out).toMatch(/Privacy\.marks = function/);
    expect(out).toMatch(/function mark/);
    expect(out).toMatch(/counter \+= start\(\)/);
    expect(out).toMatch(/counter\+\+/);
    expect(out).not.toMatch(/label|other/);
    expect(exec(out)).toBe('m4');
  });

  it('keeps a member that is written (it may be read back) and declarations that run code', () => {
    const { out } = run(
      'const Spend = { sdk: 0, table: 0, unused: 1 };\nfunction bump() { Spend.sdk++; return Spend.sdk; }\nconst LOADED = record();\nfunction record() { Spend.table = 7; return true; }',
      'main(function () { return bump() + Spend.table; });',
    );
    expect(out).toMatch(/sdk: 0/);
    expect(out).toMatch(/const LOADED = record\(\)/);
    expect(out).not.toMatch(/unused/);
    expect(exec(out)).toBe(8);
  });

  it('never lets the next statement run on into an unterminated one when it removes a statement', () => {
    const { out } = run('const a = 1\nfunction gone() {}\n(function () { globalThis.__shakeRan = (globalThis.__shakeRan || 0) + 1; })()', 'main(function () { return a; });');
    expect(exec(out)).toBe(1);
    expect(out).toMatch(/const a = 1;/);
  });

  it('refuses a part that cannot be parsed on its own', () => {
    expect(() => run('function broken( {', 'main(function () { return 1; });')).toThrow(/lib\/test-/);
  });

  it('refuses a part that could continue the statement ending the part before it', () => {
    expect(() => shake([{ text: 'const a = 1', root: true }, { text: '(function () {})()', root: true }])).toThrow(/may continue/);
  });
});

describe('shakeScript', () => {
  const parts = [
    { text: 'const TOOL = { name: "t" };', root: true },
    { text: 'function used() { return 1; }\nfunction unused() { return 2; }', root: false, key: 'lib/a.as' },
    { text: 'main(function () { return used(); });', root: true },
  ];

  it('returns the shaken script and what it removed', () => {
    const r = shakeScript(parts, { name: 't' });
    expect(r.shaken).toBe(true);
    expect(r.script).not.toMatch(/unused/);
    expect(r.info.removed).toEqual(['unused']);
    expect(exec(r.script)).toBe(1);
  });

  it('ships the script whole with a warning when it cannot be shaken', () => {
    const warnings: string[] = [];
    const broken = [...parts.slice(0, 2), { text: 'main(function ( {', root: true }];
    const r = shakeScript(broken, { name: 'broken_tool', warn: (m) => warnings.push(m) });
    expect(r.shaken).toBe(false);
    expect(r.script).toBe(broken.map((p) => p.text).join('\n'));
    expect(r.error).toBeTruthy();
    expect(warnings[0]).toMatch(/tool broken_tool could not be shaken and ships whole/);
  });

  it('throws instead with failOnFallback, and by default while a deploy runs', () => {
    const broken = [...parts.slice(0, 2), { text: 'main(function ( {', root: true }];
    expect(() => shakeScript(broken, { name: 'broken_tool', failOnFallback: true })).toThrow(/Tool broken_tool could not be shaken/);
    const was = setStrictShake(true);
    try {
      expect(() => shakeScript(broken, { name: 'broken_tool' })).toThrow(/could not be shaken/);
      expect(shakeScript(broken, { name: 'broken_tool', failOnFallback: false, warn: () => {} }).shaken).toBe(false);
    } finally {
      setStrictShake(was);
    }
  });
});

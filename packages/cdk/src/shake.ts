/**
 * Per-tool dead-code elimination (tree shaking) for composed AutessaScript.
 *
 * AutessaScript can't import, so a project that shares code builds each tool by joining a header, the shared library
 * files it uses and the tool's own file. Most of a library is unused by any one tool, and without shaking a change to
 * any library changes (and redeploys) every tool that includes it. `shakeScript` keeps only what the tool can reach:
 *
 * - Roots: every statement of a root part (the header and the tool's own file), every top-level statement that is not a
 *   declaration (assignments, calls, IIFEs), and every declaration whose initializer may have an effect when it runs.
 * - A top-level function, class, const, let or var is kept when a kept piece names it.
 * - A namespace object (`const Name = { a() {...}, b: 1 }`) keeps only the members reached as `Name.member` (or
 *   `Name['member']`) from kept code, and as `this.member` from its own kept members. Any other use of `Name` (passed as
 *   a value, `Name[expr]`, spread, `Object.keys(Name)`, `for...in`), or of `this` inside one of its kept members other
 *   than `this.member`, keeps the whole object.
 * - A write to a member (`Name.x = v`, `Name.x++`, `delete Name.x`, a top-level `Name.x = function ...`) keeps member
 *   x (it may be read back), and only x: every read of another member is itself traced, and enumerating the object
 *   keeps it whole, so no other member can be observed through the write.
 *
 * When unsure it keeps: an identifier anywhere in kept code (even a local that shadows a top-level name) counts as a use;
 * anything it can't classify is a root. The output is the input with whole statements and object members removed, in
 * the same order. Each part is parsed on its own, and library parts (those with a `key`) are parsed once per process.
 *
 * The parser is the TypeScript compiler API, loaded the first time a script is shaken (from the project, then from
 * next to this package), so `typescript` is only needed by projects that shake.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type * as TS from 'typescript';

export interface ShakePart {
  /** The part's text exactly as it is joined into the script. */
  text: string;
  /** Header and the tool's own file: every statement is kept. Libraries are not roots. */
  root: boolean;
  /** Parse cache key, such as a library's file name. Parts with the same key and text are parsed once. */
  key?: string;
}

/** What the shaker decided, to find out why a tool is large. */
export interface ShakeInfo {
  /** Namespace objects kept whole, and why. */
  whole: Map<string, string>;
  /** Namespace objects kept in part: name -> kept members. */
  partial: Map<string, string[]>;
  /** Names of removed top-level declarations. */
  removed: string[];
}

export interface ShakeScriptOptions {
  /** The tool's name, for warnings, errors and `AUTESSA_SHAKE_DEBUG`. */
  name?: string;
  /**
   * Throw instead of shipping the script whole when it can't be shaken. Default: true while `deploy` or
   * `test --before-deploy` runs (and while `deploy()` or `beforeDeploy()` runs, from code), else false.
   */
  failOnFallback?: boolean;
  /** Where a fallback warning goes. Default `console.warn`. */
  warn?: (message: string) => void;
}

export interface ShakeScriptResult {
  /** The script to deploy: shaken, or every part joined whole when it couldn't be shaken. */
  script: string;
  /** False when the script couldn't be shaken and ships whole. */
  shaken: boolean;
  /** Why it couldn't be shaken. */
  error?: string;
  /** What was kept whole, kept in part and removed (empty when not shaken). */
  info: ShakeInfo;
}

const STRICT = Symbol.for('@autessa/cdk.strictShake');

/** Marks the start and end of a run that must not ship an unshaken script (deploy, test --before-deploy). */
export function setStrictShake(on: boolean): boolean {
  const g = globalThis as Record<symbol, unknown>;
  const was = g[STRICT] === true;
  g[STRICT] = on;
  return was;
}

const isStrict = (): boolean => (globalThis as Record<symbol, unknown>)[STRICT] === true;

/**
 * Joins the parts into one tool script that carries only the code the tool can reach. When the script can't be shaken
 * (a part doesn't parse on its own, or `typescript` isn't installed) it ships whole with a warning, or, with
 * `failOnFallback` (the default during a deploy), throws.
 *
 * Set `AUTESSA_SHAKE_DEBUG` to a tool's name (or `*`) to print what each shaken tool kept whole, kept in part and
 * removed.
 */
export function shakeScript(parts: ShakePart[], opts: ShakeScriptOptions = {}): ShakeScriptResult {
  const info: ShakeInfo = { whole: new Map(), partial: new Map(), removed: [] };
  const label = opts.name ? `tool ${opts.name}` : 'a tool';
  try {
    const script = shake(parts, info);
    const debug = process.env['AUTESSA_SHAKE_DEBUG'];
    if (debug && (debug === '*' || debug === opts.name)) {
      console.log(JSON.stringify({ tool: opts.name ?? null, whole: Object.fromEntries(info.whole), partial: Object.fromEntries(info.partial), removed: info.removed }, null, 1));
    }
    return { script, shaken: true, info };
  } catch (e) {
    const error = (e as Error).message;
    if (opts.failOnFallback ?? isStrict()) {
      throw new Error(`${label[0]!.toUpperCase()}${label.slice(1)} could not be shaken (${error}). Fix the script so each part parses on its own before deploying.`);
    }
    (opts.warn ?? console.warn)(`Warning: ${label} could not be shaken and ships whole: ${error}`);
    return { script: parts.map((p) => p.text).join('\n'), shaken: false, error, info };
  }
}

// ---------------------------------------------------------------- the parser, loaded on first use

let ts: typeof TS;
let SK: typeof TS.SyntaxKind;

function loadTypeScript(): void {
  if (ts) return;
  const tries = [() => createRequire(join(process.cwd(), 'package.json')), () => createRequire(import.meta.url)];
  for (const make of tries) {
    try {
      ts = make()('typescript') as typeof TS;
      SK = ts.SyntaxKind;
      return;
    } catch {
      // next
    }
  }
  throw new Error('shaking needs the typescript package: npm install --save-dev typescript');
}

// ---------------------------------------------------------------- analysis

interface Use {
  /** Top-level names used as values (or in any way that is not a member access). */
  plain: Set<string>;
  /** Name -> members reached as Name.member. */
  members: Map<string, Set<string>>;
  /** Inside a namespace member: members reached as this.member. */
  thisMembers: Set<string>;
  /** Inside a namespace member: `this` used in some other way. */
  thisWhole: boolean;
}

interface Member { key: string; start: number; end: number; use: Use }

interface Stmt {
  pos: number;
  end: number;
  /** Declared top-level names (empty for anything that is not a declaration). */
  names: string[];
  /** Always kept: not a declaration, or its evaluation may have an effect. */
  effect: boolean;
  use: Use;
  terminated: boolean;
  /** Set for `const|let|var Name = { ...simple members... }`. */
  ns?: { name: string; objStart: number; objEnd: number; members: Member[] };
}

interface Parsed { text: string; stmts: Stmt[]; firstChar: string }

const emptyUse = (): Use => ({ plain: new Set(), members: new Map(), thisMembers: new Set(), thisWhole: false });

function propName(n: TS.PropertyName): string | null {
  if (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n) || ts.isPrivateIdentifier(n)) return n.text;
  return null;
}

/** An identifier in a position that names something rather than using a binding. */
function isNamePosition(id: TS.Identifier): boolean {
  const p = id.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.name === id) return true;
  if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isEnumMember(p)) && p.name === id) return true;
  if ((ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p) || ts.isClassExpression(p) || ts.isVariableDeclaration(p) || ts.isParameter(p)) && p.name === id) return true;
  if (ts.isBindingElement(p) && (p.name === id || p.propertyName === id)) return true;
  if ((ts.isLabeledStatement(p) || ts.isBreakStatement(p) || ts.isContinueStatement(p)) && p.label === id) return true;
  if (ts.isMetaProperty(p)) return true;
  return false;
}

function addMember(use: Use, name: string, member: string): void {
  (use.members.get(name) ?? use.members.set(name, new Set()).get(name)!).add(member);
}

/** Every top-level name the node may use, and how. `inMember` collects `this.x` for a namespace member. */
function collect(node: TS.Node, use: Use, inMember: boolean): void {
  const visit = (n: TS.Node): void => {
    if (ts.isIdentifier(n)) {
      if (isNamePosition(n)) return;
      const p = n.parent;
      if (p && ts.isPropertyAccessExpression(p) && p.expression === n) { addMember(use, n.text, p.name.text); return; }
      if (p && ts.isElementAccessExpression(p) && p.expression === n && ts.isStringLiteralLike(p.argumentExpression)) { addMember(use, n.text, p.argumentExpression.text); return; }
      use.plain.add(n.text);
      return;
    }
    if (n.kind === SK.ThisKeyword) {
      if (inMember) {
        const p = n.parent;
        if (p && ts.isPropertyAccessExpression(p) && p.expression === n) use.thisMembers.add(p.name.text);
        else if (p && ts.isElementAccessExpression(p) && p.expression === n && ts.isStringLiteralLike(p.argumentExpression)) use.thisMembers.add(p.argumentExpression.text);
        else use.thisWhole = true;
      }
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
}

/** Built-ins whose call at load time has no effect beyond its result. */
const PURE_CALLS = new Set(['Object.freeze', 'Object.keys', 'Object.values', 'Object.entries', 'Object.fromEntries', 'Array.isArray', 'Array.of', 'JSON.stringify', 'JSON.parse', 'String', 'Number', 'Boolean', 'Symbol', 'Date.UTC', 'Date.now', 'parseInt', 'parseFloat', 'encodeURIComponent', 'decodeURIComponent', 'Math.max', 'Math.min', 'Math.floor', 'Math.ceil', 'Math.round', 'Math.abs', 'Math.pow', 'String.fromCharCode']);
const PURE_NEW = new Set(['Set', 'Map', 'WeakMap', 'WeakSet', 'Date', 'RegExp', 'Error']);

function calleeName(e: TS.Expression): string | null {
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) return `${e.expression.text}.${e.name.text}`;
  return null;
}

/** Whether evaluating the expression at load time can have no effect other than producing its value. */
function isPure(e: TS.Node | undefined): boolean {
  if (!e) return true;
  switch (e.kind) {
    case SK.StringLiteral: case SK.NumericLiteral: case SK.BigIntLiteral: case SK.RegularExpressionLiteral: case SK.NoSubstitutionTemplateLiteral:
    case SK.TrueKeyword: case SK.FalseKeyword: case SK.NullKeyword: case SK.Identifier:
    case SK.FunctionExpression: case SK.ArrowFunction:
      return true;
    case SK.ClassExpression: return isPureClass(e as TS.ClassExpression);
    case SK.ParenthesizedExpression: case SK.TypeOfExpression: case SK.VoidExpression:
      return isPure((e as TS.ParenthesizedExpression).expression);
    case SK.PrefixUnaryExpression: {
      const u = e as TS.PrefixUnaryExpression;
      return u.operator !== SK.PlusPlusToken && u.operator !== SK.MinusMinusToken && isPure(u.operand);
    }
    case SK.BinaryExpression: {
      const b = e as TS.BinaryExpression;
      if (b.operatorToken.kind >= SK.FirstAssignment && b.operatorToken.kind <= SK.LastAssignment) return false;
      return isPure(b.left) && isPure(b.right);
    }
    case SK.ConditionalExpression: {
      const c = e as TS.ConditionalExpression;
      return isPure(c.condition) && isPure(c.whenTrue) && isPure(c.whenFalse);
    }
    case SK.TemplateExpression: return (e as TS.TemplateExpression).templateSpans.every((s) => isPure(s.expression));
    case SK.PropertyAccessExpression: return isPure((e as TS.PropertyAccessExpression).expression);
    case SK.ElementAccessExpression: {
      const a = e as TS.ElementAccessExpression;
      return isPure(a.expression) && isPure(a.argumentExpression);
    }
    case SK.ArrayLiteralExpression: return (e as TS.ArrayLiteralExpression).elements.every((x) => !ts.isSpreadElement(x) && isPure(x));
    case SK.ObjectLiteralExpression:
      return (e as TS.ObjectLiteralExpression).properties.every((p) => {
        if (ts.isPropertyAssignment(p)) return (!ts.isComputedPropertyName(p.name) || isPure(p.name.expression)) && isPure(p.initializer);
        if (ts.isShorthandPropertyAssignment(p)) return !p.objectAssignmentInitializer;
        if (ts.isMethodDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) return !ts.isComputedPropertyName(p.name) || isPure(p.name.expression);
        return false; // spread: may run getters
      });
    case SK.CallExpression: {
      const c = e as TS.CallExpression;
      const name = calleeName(c.expression);
      return !!name && PURE_CALLS.has(name) && !c.questionDotToken && c.arguments.every((a) => !ts.isSpreadElement(a) && isPure(a));
    }
    case SK.NewExpression: {
      const c = e as TS.NewExpression;
      const name = calleeName(c.expression);
      return !!name && PURE_NEW.has(name) && (c.arguments ?? []).every((a) => !ts.isSpreadElement(a) && isPure(a));
    }
    default: return false;
  }
}

function isPureClass(c: TS.ClassLikeDeclaration): boolean {
  for (const h of c.heritageClauses ?? []) for (const t of h.types) if (!isPure(t.expression)) return false;
  for (const m of c.members) {
    if (ts.isClassStaticBlockDeclaration(m)) return false;
    if (m.name && ts.isComputedPropertyName(m.name) && !isPure(m.name.expression)) return false;
    if (ts.isPropertyDeclaration(m) && m.modifiers?.some((x) => x.kind === SK.StaticKeyword) && !isPure(m.initializer)) return false;
  }
  return true;
}

function bindingNames(n: TS.BindingName, out: string[]): void {
  if (ts.isIdentifier(n)) out.push(n.text);
  else for (const el of n.elements) if (!ts.isOmittedExpression(el)) bindingNames(el.name, out);
}

/** A namespace object's members, or null when one is not simple (computed key, spread) or not pure. */
function namespaceMembers(obj: TS.ObjectLiteralExpression): Member[] | null {
  const out: Member[] = [];
  for (const p of obj.properties) {
    let key: string | null = null;
    if (ts.isPropertyAssignment(p)) { key = propName(p.name); if (!isPure(p.initializer)) return null; }
    else if (ts.isShorthandPropertyAssignment(p)) { if (p.objectAssignmentInitializer) return null; key = p.name.text; }
    else if (ts.isMethodDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) key = propName(p.name);
    if (key === null) return null;
    const use = emptyUse();
    if (ts.isShorthandPropertyAssignment(p)) use.plain.add(p.name.text);
    else collect(p, use, true);
    out.push({ key, start: p.getStart(), end: p.end, use });
  }
  return out;
}

const PARSED = new Map<string, Parsed>();

function parsePart(text: string, key: string | undefined): Parsed {
  const cacheKey = key ? `${key}\u0000${text}` : null;
  const hit = cacheKey ? PARSED.get(cacheKey) : undefined;
  if (hit) return hit;
  const sf = ts.createSourceFile(key ?? 'part.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const diags = (sf as unknown as { parseDiagnostics?: TS.Diagnostic[] }).parseDiagnostics ?? [];
  if (diags.length) {
    const d = diags[0]!;
    const { line, character } = sf.getLineAndCharacterOfPosition(d.start ?? 0);
    throw new Error(`${key ?? 'script'}:${line + 1}:${character + 1} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
  }
  const stmts: Stmt[] = sf.statements.map((s) => {
    const raw = text.slice(s.getStart(), s.end);
    const base: Stmt = { pos: s.pos, end: s.end, names: [], effect: true, use: emptyUse(), terminated: raw.endsWith(';') || ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) };
    if (ts.isFunctionDeclaration(s) && s.name && s.body) {
      base.names = [s.name.text];
      base.effect = false;
    } else if (ts.isClassDeclaration(s) && s.name) {
      base.names = [s.name.text];
      base.effect = !isPureClass(s);
    } else if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) bindingNames(d.name, base.names);
      // Destructuring runs getters; any impure initializer runs code.
      base.effect = s.declarationList.declarations.some((d) => !ts.isIdentifier(d.name) || !isPure(d.initializer));
      const only = s.declarationList.declarations.length === 1 ? s.declarationList.declarations[0]! : null;
      if (!base.effect && only && ts.isIdentifier(only.name) && only.initializer && ts.isObjectLiteralExpression(only.initializer)) {
        const members = namespaceMembers(only.initializer);
        if (members) {
          base.ns = { name: only.name.text, objStart: only.initializer.getStart(), objEnd: only.initializer.end, members };
          return base;
        }
      }
    }
    collect(s, base.use, false);
    return base;
  });
  const parsed: Parsed = { text, stmts, firstChar: sf.statements.length ? text.charAt(sf.statements[0]!.getStart()) : '' };
  if (cacheKey) PARSED.set(cacheKey, parsed);
  return parsed;
}

/** Characters that, starting a statement, could continue an unterminated statement before it. */
const CONTINUES = /^[([`+\-/*,.?:=<>&|%]/;

/**
 * The joined script with every unreachable declaration and namespace member removed. Throws when a part can't be
 * parsed on its own, or when a part could run on into the statement that ends the part before it. `shakeScript` is the
 * version that falls back to the whole script.
 */
export function shake(parts: ShakePart[], info?: ShakeInfo): string {
  loadTypeScript();
  const parsed = parts.map((p) => parsePart(p.text, p.root ? undefined : p.key));
  // Each part is parsed alone; that is only how the joined script parses when no statement runs on into the next part.
  for (let i = 1; i < parsed.length; i++) {
    const prev = parsed[i - 1]!.stmts.at(-1);
    if (prev && !prev.terminated && CONTINUES.test(parsed[i]!.firstChar)) throw new Error(`part ${i} may continue the statement that ends part ${i - 1}`);
  }

  const all: { s: Stmt; root: boolean }[] = parsed.flatMap((p, i) => p.stmts.map((s) => ({ s, root: parts[i]!.root })));
  const decls = new Map<string, Stmt[]>();
  for (const { s } of all) for (const n of s.names) (decls.get(n) ?? decls.set(n, []).get(n)!).push(s);
  // A namespace is shaken only when it is the name's one declaration.
  const nsOf = (name: string): Stmt | undefined => { const d = decls.get(name); return d && d.length === 1 && d[0]!.ns ? d[0] : undefined; };

  const kept = new Set<Stmt>();
  const whole = new Set<Stmt>();
  const keptMembers = new Map<Stmt, Set<string>>();
  const queue: { use: Use; self?: string; from: string }[] = [];

  const keepStmt = (s: Stmt, why: string): void => {
    if (s.ns) { keepWhole(s, why); return; }
    if (kept.has(s)) return;
    kept.add(s);
    queue.push({ use: s.use, from: s.names[0] ?? 'a top-level statement' });
  };
  const keepWhole = (s: Stmt, why: string): void => {
    if (whole.has(s)) return;
    whole.add(s);
    info?.whole.set(s.ns!.name, why);
    kept.add(s);
    for (const m of s.ns!.members) keepMember(s, m.key);
  };
  const keepMember = (s: Stmt, key: string): void => {
    kept.add(s);
    const have = keptMembers.get(s) ?? keptMembers.set(s, new Set()).get(s)!;
    if (have.has(key)) return;
    have.add(key);
    for (const m of s.ns!.members) if (m.key === key) queue.push({ use: m.use, self: s.ns!.name, from: `${s.ns!.name}.${key}` });
  };
  const useName = (name: string, from: string): void => { for (const s of decls.get(name) ?? []) keepStmt(s, `used as a value by ${from}`); };
  const useMember = (name: string, key: string, from: string): void => {
    const ns = nsOf(name);
    if (ns) keepMember(ns, key);
    else useName(name, from);
  };

  for (const { s, root } of all) if (root || s.effect || !s.names.length) keepStmt(s, root ? 'declared in a root part' : 'its declaration runs code');
  while (queue.length) {
    const { use, self, from } = queue.pop()!;
    for (const n of use.plain) useName(n, from);
    for (const [n, ms] of use.members) for (const m of ms) useMember(n, m, from);
    if (self !== undefined) {
      const ns = nsOf(self);
      if (ns) {
        if (use.thisWhole) keepWhole(ns, `this used as a value in ${from}`);
        for (const m of use.thisMembers) keepMember(ns, m);
      }
    }
  }

  if (info) {
    for (const { s } of all) {
      if (!kept.has(s)) info.removed.push(...s.names);
      else if (s.ns && !whole.has(s)) info.partial.set(s.ns.name, [...(keptMembers.get(s) ?? [])]);
    }
  }
  let terminated = true;
  return parsed.map((p) => {
    let out = '';
    let at = 0;
    for (const s of p.stmts) {
      if (!kept.has(s)) {
        out += p.text.slice(at, s.pos) + (terminated ? '' : ';');
        terminated = true;
        at = s.end;
        continue;
      }
      if (s.ns && !whole.has(s)) {
        const have = keptMembers.get(s) ?? new Set<string>();
        const members = s.ns.members.filter((m) => have.has(m.key));
        if (members.length < s.ns.members.length) {
          const body = members.length ? `{\n${members.map((m) => '  ' + p.text.slice(m.start, m.end)).join(',\n')}\n}` : '{}';
          out += p.text.slice(at, s.ns.objStart) + body;
          at = s.ns.objEnd;
        }
      }
      terminated = s.terminated;
    }
    return out + p.text.slice(at);
  }).join('\n');
}

/**
 * The `autessa.*` methods an AutessaScript tool can call at runtime. The list in sdk-methods.json is
 * generated from the platform's SDK manifest by scripts/sync-autessascript-sdk.mjs, with the names the
 * runtime gives them, so the local runner, test stubs and `test --before-deploy` refuse any other name
 * (a script that calls one fails in Autessa with "Cannot read property ... of undefined").
 */
import list from './sdk-methods.json';

export const SDK_METHODS: ReadonlySet<string> = new Set(list.methods);
/** Every proper prefix of a method: `app`, `app.domains`, `connectors.gmail`, ... */
const BRANCHES: ReadonlySet<string> = new Set(
  list.methods.flatMap((m) => {
    const parts = m.split('.');
    return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('.'));
  }),
);

export const SDK_SOURCE = list.source;

export function isSdkMethod(path: string): boolean {
  return SDK_METHODS.has(path);
}

/** Whether `path` is a namespace (an object holding methods) in the runtime tree. */
export function isSdkBranch(path: string): boolean {
  return BRANCHES.has(path);
}

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(up + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]!;
}

const words = (s: string): string[] => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((w) => w.replace(/s$/, ''));

/** How alike two segments are: 3 the same, 2 one contains the other or a typo apart, 1 a shared word, else 0. */
function segmentScore(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x === y) return 3;
  if ((x.length >= 3 && y.includes(x)) || (y.length >= 3 && x.includes(y))) return 2;
  if (editDistance(x, y) <= Math.max(1, Math.floor(Math.min(x.length, y.length) / 4))) return 2;
  const wa = words(a);
  return words(b).some((w) => wa.includes(w)) ? 1 : 0;
}

/** Each of `want`'s segments matched to its best unused segment in `have`. */
function overlap(want: string[], have: string[]): number {
  const free = [...have];
  let total = 0;
  for (const w of want) {
    let best = -1;
    let at = -1;
    free.forEach((h, i) => {
      const s = segmentScore(w, h);
      if (s > best) [best, at] = [s, i];
    });
    if (best > 0) {
      total += best;
      free.splice(at, 1);
    }
  }
  return total;
}

/**
 * The runtime method most like `path`: the same trailing method name (or a near typo of it) under the
 * most similar namespace segments, in any order. `apps.get` -> `app.get`,
 * `gmail.connectors.all` -> `connectors.gmail.all`. Null when nothing is close.
 */
export function suggestSdkMethod(path: string): string | null {
  const parts = path.split('.').filter(Boolean);
  if (!parts.length) return null;
  const method = parts[parts.length - 1]!;
  const prefix = parts.slice(0, -1);
  let best: { name: string; score: number } | null = null;
  for (const name of SDK_METHODS) {
    const cand = name.split('.');
    const m = cand[cand.length - 1]!;
    const methodScore = m === method ? 6 : m.toLowerCase() === method.toLowerCase() || editDistance(m.toLowerCase(), method.toLowerCase()) <= 2 ? 3 : 0;
    // Calling a namespace (autessa.autessadb.query(...)): a method inside it whose name repeats it.
    const inside = isSdkBranch(path) && name.startsWith(`${path}.`) ? 4 : 0;
    if (!methodScore && !inside) continue;
    const shared = overlap(prefix, cand.slice(0, -1));
    // Only the method name in common (agents.list vs autodocs.list) is no suggestion.
    if (prefix.length && !shared && !inside) continue;
    let lead = 0;
    while (lead < parts.length && lead < cand.length && parts[lead] === cand[lead]) lead++;
    const score = methodScore + inside + shared + lead * 0.5 - Math.abs(cand.length - parts.length) * 0.25;
    if (!best || score > best.score || (score === best.score && name < best.name)) best = { name, score };
  }
  return best && best.score >= 6 ? best.name : null;
}

/** "autessa.apps.get isn't available in Autessa scripts. Did you mean autessa.app.get?" */
export function unknownSdkMessage(path: string): string {
  const suggestion = suggestSdkMethod(path);
  return `autessa.${path} isn't available in Autessa scripts.${suggestion ? ` Did you mean autessa.${suggestion}?` : ''}`;
}

/** A use of `autessa.<path>` in a script that the runtime doesn't have. */
export interface SdkUse {
  path: string;
  line: number;
  message: string;
}

/**
 * Blanks comments and the text of string literals (keeping their quotes and the length of the source, so
 * offsets still line up), leaving only code. Template literals keep their `${...}` code.
 */
function codeOnly(src: string): string {
  const out = src.split('');
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  const braces: number[] = []; // depth of `{` at each open template's `${`
  let depth = 0;
  let i = 0;
  let prev = ''; // the last code character, to tell a regex literal from a division
  const template = (start: number): number => {
    // Scans template text from `start` up to its closing backtick or a `${`.
    let j = start;
    while (j < src.length && src[j] !== '`') {
      if (src[j] === '\\') j += 2;
      else if (src[j] === '$' && src[j + 1] === '{') {
        blank(start, j);
        braces.push(depth);
        depth++;
        return j + 2;
      } else j++;
    }
    blank(start, j);
    return j + 1;
  };
  while (i < src.length) {
    const c = src[i]!;
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      const end = src.indexOf('\n', i);
      blank(i, end < 0 ? src.length : end);
      i = end < 0 ? src.length : end;
    } else if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      blank(i, end < 0 ? src.length : end + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      blank(i + 1, j);
      i = j + 1;
      prev = c;
    } else if (c === '`') {
      i = template(i + 1);
      prev = '`';
    } else if (c === '}' && braces.length && braces[braces.length - 1] === depth - 1) {
      braces.pop();
      depth--;
      i = template(i + 1);
      prev = '`';
    } else if (c === '/' && (prev === '' || '(,=:[!&|?{};+-*%<>~^'.includes(prev) || /\b(return|typeof|case|in|of)\s*$/.test(src.slice(Math.max(0, i - 8), i)))) {
      let j = i + 1;
      let cls = false;
      while (j < src.length && src[j] !== '\n' && (cls || src[j] !== '/')) {
        if (src[j] === '\\') j++;
        else if (src[j] === '[') cls = true;
        else if (src[j] === ']') cls = false;
        j++;
      }
      blank(i + 1, j);
      i = j + 1;
      prev = '/';
    } else {
      if (c === '{') depth++;
      else if (c === '}') depth--;
      if (!/\s/.test(c)) prev = c;
      i++;
    }
  }
  return out.join('');
}

const USE = /(?<![\w$.])autessa((?:\s*\.\s*[A-Za-z_$][\w$]*)+)(\s*\[\s*(?:(['"])([^'"\n]*)\3|[^\]]*)\s*\])?(\s*\()?/g;

/**
 * Every `autessa.<path>` in `source` that the runtime tree doesn't have: a call to anything but a method
 * (`autessa.apps.get(...)`), an index into anything but a namespace (`autessa.app.domains[method]`
 * needs `app.domains`), and a reference to a name that is neither.
 */
export function findUnknownSdkUses(source: string): SdkUse[] {
  const code = codeOnly(source);
  const found: SdkUse[] = [];
  for (const m of code.matchAll(USE)) {
    const dotted = m[1]!.replace(/\s+/g, '').slice(1);
    const bracket = m[2];
    // A string key keeps its text in the source (the scan blanked it in `code`).
    const key = bracket && m[3] ? /\[\s*['"]([^'"\n]*)['"]/.exec(source.slice(m.index! + m[0].indexOf(bracket), m.index! + m[0].length))?.[1] : undefined;
    const called = m[5] !== undefined;
    let path = dotted;
    let ok: boolean;
    if (bracket && key !== undefined) {
      path = `${dotted}.${key}`;
      ok = called ? isSdkMethod(path) : isSdkMethod(path) || isSdkBranch(path);
    } else if (bracket) {
      ok = isSdkBranch(dotted);
    } else if (called) {
      ok = isSdkMethod(dotted);
    } else {
      // A bare reference may read a function's own properties (autessa.app.get.name), so check the longest known prefix.
      ok = knownReference(dotted);
    }
    if (ok) continue;
    const line = source.slice(0, m.index!).split('\n').length;
    const message = bracket && key === undefined
      ? `autessa.${dotted}[...] isn't available in Autessa scripts: autessa.${dotted} is not a namespace.${suggestBranch(dotted)}`
      : unknownSdkMessage(path);
    found.push({ path: bracket && key === undefined ? dotted : path, line, message });
  }
  return found;
}

/** Namespaces all the way down, or a method followed by its own properties. */
function knownReference(dotted: string): boolean {
  const parts = dotted.split('.');
  for (let i = 1; i <= parts.length; i++) {
    const prefix = parts.slice(0, i).join('.');
    if (isSdkMethod(prefix)) return true;
    if (!isSdkBranch(prefix)) return false;
  }
  return true;
}

/** For `autessa.apps.domains[x]`:the namespace whose methods look most alike. */
function suggestBranch(path: string): string {
  const parts = path.split('.');
  let best: { name: string; score: number } | null = null;
  for (const b of BRANCHES) {
    const cand = b.split('.');
    const score = overlap(parts, cand) - Math.abs(cand.length - parts.length) * 0.25;
    if (score >= 3 && (!best || score > best.score || (score === best.score && b < best.name))) best = { name: b, score };
  }
  return best ? ` Did you mean autessa.${best.name}?` : '';
}

/**
 * Why an `sdk` stub can't be used, or null. Stubs name the method by its path (`app.get`); one for a
 * name the runtime doesn't have would let a test pass on a call that fails in Autessa. `poweruser.*`
 * paths answer an app's admin-client calls in `autessa-cdk dev`, not script calls.
 */
export function sdkStubProblem(path: unknown): string | null {
  if (path === undefined || path === null) return null;
  const p = String(path);
  if (p.startsWith('poweruser.') || isSdkMethod(p)) return null;
  if (p.startsWith('autessa.') && isSdkMethod(p.slice(8))) return `An sdk stub names "${p}". Name the method without "autessa.": ${p.slice(8)}.`;
  const suggestion = suggestSdkMethod(p);
  return `An sdk stub names autessa.${p}, which isn't available in Autessa scripts, so a test using it can't pass in Autessa.${suggestion ? ` Did you mean autessa.${suggestion}?` : ''}`;
}

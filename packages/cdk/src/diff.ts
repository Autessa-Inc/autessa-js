import type { Change, PreviewResponse, DriftedPermission } from '@autessa/core';

const LEVELS = ['NONE', 'VIEW', 'READ', 'USE', 'WRITE', 'EDIT', 'PUBLISH', 'ADMIN'];
const OPS = ['READ', 'WRITE', 'DELETE'];

function levelOf(x: unknown): number {
  if (typeof x === 'string') return LEVELS.indexOf(x.toUpperCase());
  if (x && typeof x === 'object' && 'level' in x) return levelOf((x as { level: unknown }).level);
  return -1;
}

function listOf(x: unknown, key: string): string[] | undefined {
  if (x && typeof x === 'object' && Array.isArray((x as Record<string, unknown>)[key])) {
    return ((x as Record<string, unknown>)[key] as unknown[]).map(String);
  }
  return undefined;
}

/**
 * Whether a permission change gives anyone more access. Uses the server's `widens` flag
 * when present; otherwise compares levels (VIEW < USE < EDIT < ADMIN), added permissions,
 * operations and roles, and treats a brand-new grant as widening.
 */
export function changeWidens(change: Change): boolean {
  const p = change.permission;
  if (!p) return false;
  if (typeof p.widens === 'boolean') return p.widens;
  const { before, after } = p;
  if (change.action === 'DELETE') return false;
  if (isAppGrants(before) || isAppGrants(after)) {
    const had = new Set(appGrantItems(before));
    return appGrantItems(after).some((x) => !had.has(x));
  }
  if (!before || (typeof before === 'object' && Object.keys(before).length === 0)) return !!after;
  if (!after) return false;
  const lb = levelOf(before);
  const la = levelOf(after);
  if (lb >= 0 && la >= 0 && la > lb) return true;
  for (const key of ['permissions', 'operations', 'roles', 'grants']) {
    const b = new Set(listOf(before, key) ?? []);
    const a = listOf(after, key);
    if (a?.some((x) => !b.has(x))) return true;
  }
  return false;
}

function stable(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(stable).join(',')}]`;
  if (x && typeof x === 'object') {
    return `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${stable((x as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(x) ?? 'null';
}

/**
 * True when the change's permission actually changes access. The preview also reports a permission it
 * leaves as it is (a role kept because prune is off: the same before and after), which is no access change.
 */
export function changeAccess(change: Change): boolean {
  const p = change.permission;
  if (!p) return false;
  return stable(p.before) !== stable(p.after) || changeWidens(change);
}

export interface DiffSummary {
  create: number;
  update: number;
  delete: number;
  unchanged: number;
  permissionChanges: number;
  widens: number;
  drifted: number;
  /** Changes that cost money (`costBearing`, marked WILL PURCHASE), such as buying a phone number. */
  purchases: number;
  /** Changes that take over a resource already in the tenant (`adopted`, marked ADOPT). */
  adopts: number;
  /** Changes that delete data (`destructive`, marked DELETES DATA): dropped columns. */
  destructive: number;
}

/** The server's mark in `fields` on an adopted resource. Printed on its own line, so left out of the field list. */
const ADOPT_FIELD = 'ADOPT existing resource';

/** True when the deploy takes over a resource already in the tenant under this name. */
export function changeAdopted(change: Change): boolean {
  return change.adopted === true || (change.fields ?? []).includes(ADOPT_FIELD);
}

/** True when applying the change deletes data. */
export function changeDestructive(change: Change): boolean {
  return change.destructive === true;
}

/** The change's fields, without the adopt mark. */
function fieldsOf(change: Change): string[] {
  return (change.fields ?? []).filter((f) => f !== ADOPT_FIELD);
}

/** What the change deletes: the columns it names, or the resource. */
function destructiveText(c: Change): string {
  const columns = (c.fields ?? []).filter((f) => f.startsWith('-column '));
  return columns.length ? columns.join(', ') : `${c.kind ?? ''} ${c.logicalId ?? ''}`.trim();
}

/** True when applying the change costs money (the server marks it `costBearing`, note `WILL PURCHASE ...`). */
export function changeCostBearing(change: Change): boolean {
  return change.costBearing === true || /^WILL PURCHASE/i.test(change.note ?? '');
}

export function summarize(preview: PreviewResponse): DiffSummary {
  const s: DiffSummary = { create: 0, update: 0, delete: 0, unchanged: 0, permissionChanges: 0, widens: 0, drifted: preview.driftedPermissions?.length ?? 0, purchases: 0, adopts: 0, destructive: 0 };
  for (const c of preview.changes ?? []) {
    if (c.action === 'CREATE') s.create++;
    else if (c.action === 'UPDATE') s.update++;
    else if (c.action === 'DELETE') s.delete++;
    else s.unchanged++;
    if (changeAccess(c)) {
      s.permissionChanges++;
      if (changeWidens(c)) s.widens++;
    }
    if (changeCostBearing(c)) s.purchases++;
    if (changeAdopted(c)) s.adopts++;
    if (changeDestructive(c)) s.destructive++;
  }
  if (preview.costBearing === true && s.purchases === 0) s.purchases = 1;
  if (preview.adopts === true && s.adopts === 0) s.adopts = 1;
  if (preview.destructive === true && s.destructive === 0) s.destructive = 1;
  // The server's own verdict for the whole deploy.
  if (preview.widens === true && s.widens === 0) s.widens = 1;
  return s;
}

/** True when anything (resources or permissions) would change. */
export function hasChanges(s: DiffSummary): boolean {
  return s.create + s.update + s.delete + s.permissionChanges > 0;
}

function short(x: unknown): string {
  if (x === undefined || x === null) return 'none';
  if (typeof x !== 'object') return String(x);
  const o = x as Record<string, unknown>;
  if (typeof o['level'] === 'string') {
    const who = o['principal'] && typeof o['principal'] === 'object' ? `${(o['principal'] as Record<string, unknown>)['kind'] ?? ''}:${(o['principal'] as Record<string, unknown>)['ref'] ?? ''} ` : '';
    return `${who}${o['level']}`;
  }
  const s = JSON.stringify(x);
  return s.length > 80 ? `${s.slice(0, 77)}...` : s;
}

const APP_GRANT_KEYS = ['tools', 'agents', 'managers', 'tables'];

/** An app's grants (`{tools, agents, managers, tables}`), as `apps[].grants` and its preview line carry them. */
function isAppGrants(x: unknown): x is Record<string, unknown> {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
  const keys = Object.keys(x);
  return keys.length > 0 && keys.every((k) => APP_GRANT_KEYS.includes(k));
}

/** One string per thing granted: `tool:X`, `table:T:READ`. */
function appGrantItems(x: unknown): string[] {
  if (!isAppGrants(x)) return [];
  const out: string[] = [];
  for (const k of ['tools', 'agents', 'managers']) for (const v of (x[k] as unknown[] | undefined) ?? []) out.push(`${k.slice(0, -1)}:${String(v)}`);
  for (const t of (x['tables'] as Array<{ table?: unknown; operations?: unknown[] }> | undefined) ?? []) {
    for (const o of t.operations ?? []) out.push(`table:${String(t.table)}:${String(o)}`);
  }
  return out;
}

function appGrantsText(x: unknown): string {
  if (!isAppGrants(x)) return 'none';
  const parts: string[] = [];
  for (const k of ['tools', 'agents', 'managers']) {
    const list = (x[k] as unknown[] | undefined) ?? [];
    if (list.length) parts.push(`${k} ${list.map(String).join(', ')}`);
  }
  const tables = (x['tables'] as Array<{ table?: unknown; operations?: unknown[] }> | undefined) ?? [];
  if (tables.length) parts.push(`tables ${tables.map((t) => `${String(t.table)} (${(t.operations ?? []).map(String).join('/')})`).join(', ')}`);
  return parts.join('; ') || 'none';
}

function permissionText(c: Change): string {
  if (c.permission && (isAppGrants(c.permission.before) || isAppGrants(c.permission.after))) {
    const subject = c.permission.subject ?? `grants of app ${c.logicalId}`;
    return `${subject}: ${appGrantsText(c.permission.before)} -> ${appGrantsText(c.permission.after)}`;
  }
  if (!c.permission) return '';
  const who = c.permission.subject ? `${c.permission.subject}: ` : '';
  return `${who}${short(c.permission.before)} -> ${short(c.permission.after)}`;
}

/** One permission changed outside the project: who, what level, and what this deploy does about it. */
function driftText(d: DriftedPermission): string {
  const parts = [d.subject, d.level].filter(Boolean).join(' ');
  return `${d.logicalId ?? ''}${parts ? `  ${parts}` : ''}${d.resolution ? ` (${d.resolution.toLowerCase()})` : ''}`;
}

export interface RenderOptions {
  color?: boolean;
  /** Show NOOP rows too. */
  verbose?: boolean;
}

const ANSI = { red: '\u001b[31m', green: '\u001b[32m', yellow: '\u001b[33m', cyan: '\u001b[36m', bold: '\u001b[1m', dim: '\u001b[2m', reset: '\u001b[0m' };

/** Renders a preview for a terminal. */
export function renderDiff(label: string, tenant: string, preview: PreviewResponse, opts: RenderOptions = {}): string {
  const c = (code: keyof typeof ANSI, s: string): string => (opts.color ? `${ANSI[code]}${s}${ANSI.reset}` : s);
  const lines: string[] = [c('bold', `Stage ${label} (tenant ${tenant})`)];
  const changes = (preview.changes ?? []).filter((x) => opts.verbose || x.action !== 'NOOP' || changeAccess(x));
  const kindW = Math.max(4, ...changes.map((x) => (x.kind ?? '').length));
  const idW = Math.max(10, ...changes.map((x) => (x.logicalId ?? '').length));
  for (const ch of changes) {
    const sym = ch.action === 'CREATE' ? c('green', '+ create') : ch.action === 'UPDATE' ? c('yellow', '~ update') : ch.action === 'DELETE' ? c('red', '- delete') : c('dim', '= same  ');
    let line = `  ${sym}  ${(ch.kind ?? '').padEnd(kindW)}  ${(ch.logicalId ?? '').padEnd(idW)}`;
    const fields = fieldsOf(ch);
    if (fields.length && (ch.action === 'UPDATE' || changeAdopted(ch))) line += `  ${c('dim', `(${fields.join(', ')})`)}`;
    lines.push(line.trimEnd());
    if (changeAdopted(ch)) lines.push(`      ${c('yellow', c('bold', 'ADOPT'))}  ${ch.note ?? 'Already in this tenant under this name. The project\'s version replaces it.'}`);
    if (changeDestructive(ch)) lines.push(`      ${c('red', c('bold', 'DELETES DATA'))}  ${destructiveText(ch)}`);
    if (changeCostBearing(ch)) {
      lines.push(`      ${c('red', c('bold', 'WILL PURCHASE'))}  ${purchaseText(ch)}`);
    }
    if (changeAccess(ch)) {
      const widens = changeWidens(ch);
      lines.push(`      ${c('cyan', 'permission')} ${permissionText(ch)}${widens ? `  ${c('red', c('bold', 'WIDENS ACCESS'))}` : ''}`);
    }
  }
  if (changes.length === 0) lines.push(c('dim', '  No changes.'));
  const { purchases: buys, adopts, destructive } = summarize(preview);
  if (buys) {
    lines.push('', c('red', c('bold', `WILL PURCHASE: this deploy costs money (${buys} change${buys === 1 ? '' : 's'}). deploy needs --allow-purchase.`)));
  }
  if (adopts) {
    lines.push('', c('yellow', c('bold', `ADOPT: this deploy takes over ${adopts} existing resource${adopts === 1 ? '' : 's'}; the project's version replaces ${adopts === 1 ? 'it' : 'them'}. deploy needs --adopt.`)));
  }
  if (destructive) {
    lines.push('', c('red', c('bold', `DELETES DATA: ${destructive} change${destructive === 1 ? ' deletes' : 's delete'} columns and their data. deploy needs --allow-destructive.`)));
  }
  if (preview.driftedPermissions?.length) {
    lines.push('', c('yellow', 'Permissions changed outside this project (drift):'));
    for (const d of preview.driftedPermissions) lines.push(`  ! ${driftText(d)}`);
  }
  if (preview.warnings?.length) {
    lines.push('', c('yellow', 'Warnings:'));
    for (const w of preview.warnings) lines.push(`  - ${w}`);
  }
  const s = summarize(preview);
  lines.push(
    '',
    `Summary: ${s.create} to create, ${s.update} to update, ${s.delete} to delete, ${s.permissionChanges} permission change${s.permissionChanges === 1 ? '' : 's'}` +
      (s.widens ? c('red', ` (${s.widens} widen${s.widens === 1 ? 's' : ''} access)`) : '') +
      (s.drifted ? `, ${s.drifted} drifted` : '') +
      (s.purchases ? c('red', `, ${s.purchases} WILL PURCHASE`) : '') +
      (s.adopts ? c('yellow', `, ${s.adopts} ADOPT`) : '') +
      (s.destructive ? c('red', `, ${s.destructive} DELETES DATA`) : ''),
  );
  return lines.join('\n');
}

/** The purchase note without its `WILL PURCHASE` lead. */
function purchaseText(c: Change): string {
  return (c.note ?? '').replace(/^WILL PURCHASE[:\s-]*/i, '').trim() || `${c.kind ?? ''} ${c.logicalId ?? ''}`.trim();
}

function mdEscape(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/** Renders a preview as GitHub-flavored markdown (for PR comments and job summaries). */
export function renderDiffMarkdown(label: string, tenant: string, preview: PreviewResponse): string {
  const s = summarize(preview);
  const out: string[] = [`### Stage \`${label}\` (tenant \`${tenant}\`)`, ''];
  out.push(
    `**${s.create}** to create, **${s.update}** to update, **${s.delete}** to delete, **${s.permissionChanges}** permission change${s.permissionChanges === 1 ? '' : 's'}` +
      (s.widens ? `, **${s.widens} widen${s.widens === 1 ? 's' : ''} access**` : '') +
      (s.purchases ? `, **${s.purchases} WILL PURCHASE**` : '') +
      (s.adopts ? `, **${s.adopts} ADOPT**` : '') +
      (s.destructive ? `, **${s.destructive} DELETES DATA**` : ''),
    '',
  );
  if (s.purchases) {
    out.push('> [!CAUTION]', `> **WILL PURCHASE:** this deploy costs money (${s.purchases} change${s.purchases === 1 ? '' : 's'}). It runs only with \`allow-purchase: true\` (\`--allow-purchase\`).`, '');
  }
  if (s.destructive) {
    out.push('> [!CAUTION]', `> **DELETES DATA:** ${s.destructive} change${s.destructive === 1 ? ' deletes' : 's delete'} columns and their data. It runs only with \`allow-destructive: true\` (\`--allow-destructive\`).`, '');
  }
  if (s.adopts) {
    out.push('> [!WARNING]', `> **ADOPT:** this deploy takes over ${s.adopts} existing resource${s.adopts === 1 ? '' : 's'}, and the project's version replaces ${s.adopts === 1 ? 'it' : 'them'}. It runs only with \`adopt: true\` (\`--adopt\`).`, '');
  }
  if (s.widens) out.push('> [!WARNING]', `> This deploy gives more access to ${s.widens} resource${s.widens === 1 ? '' : 's'}. Review the rows marked **WIDENS ACCESS**.`, '');
  const rows = (preview.changes ?? []).filter((x) => x.action !== 'NOOP' || changeAccess(x));
  if (rows.length) {
    out.push('| Change | Kind | Logical ID | Details |', '|---|---|---|---|');
    for (const ch of rows) {
      const details: string[] = [];
      const fields = fieldsOf(ch);
      if ((ch.action === 'UPDATE' || changeAdopted(ch)) && fields.length) details.push(fields.join(', '));
      if (changeAdopted(ch)) details.push('**ADOPT** existing resource');
      if (changeDestructive(ch)) details.push(`**DELETES DATA** ${destructiveText(ch)}`);
      if (changeCostBearing(ch)) details.push(`**WILL PURCHASE** ${purchaseText(ch)}`);
      if (changeAccess(ch)) details.push(`permission: ${permissionText(ch)}${changeWidens(ch) ? ' **WIDENS ACCESS**' : ''}`);
      out.push(`| ${(ch.action ?? 'NOOP').toLowerCase()} | ${mdEscape(ch.kind ?? '')} | \`${mdEscape(ch.logicalId ?? '')}\` | ${mdEscape(details.join('; '))} |`);
    }
    out.push('');
  } else {
    out.push('No changes.', '');
  }
  if (preview.driftedPermissions?.length) {
    out.push('**Permissions changed outside this project (drift):**', '');
    for (const d of preview.driftedPermissions) out.push(`- ${mdEscape(driftText(d))}`);
    out.push('');
  }
  if (preview.warnings?.length) {
    out.push('**Warnings:**', '', ...preview.warnings.map((w) => `- ${w}`), '');
  }
  return out.join('\n');
}

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { parse as parseYaml } from 'yaml';
import type { ManifestV2 } from '@autessa/core';
import { isProject, type Project } from './constructs';

/**
 * Names the tenant a deploy request means to change. The server refuses the request, before changing anything, when
 * the deploy key belongs to a different tenant.
 */
export const TENANT_HEADER = 'X-Autessa-Tenant';

export const CONFIG_FILES = ['autessa.config.ts', 'autessa.config.mts', 'autessa.config.js', 'autessa.config.mjs', 'autessa.yaml', 'autessa.yml'];
export const STAGES_FILES = ['autessa.stages.yaml', 'autessa.stages.yml'];
/** The shared deploy key variable: a stage without its own `deployKeyEnv` reads its key from here. Also the start of a fanout tenant's default variable. */
const DEFAULT_KEY_ENV = 'AUTESSA_DEPLOY_KEY';

export type LoadedProject =
  /** `stageAware`: the config exported a function, so it may build a different project per stage. */
  | { kind: 'code'; path: string; project: Project; stageAware: boolean }
  | { kind: 'yaml'; path: string; doc: Record<string, unknown> };

/** What a config that exports a function receives: the stage being built, when there is one. */
export interface ProjectContext {
  stage?: string;
  tenant?: string;
  variables?: Record<string, string | number | boolean>;
}

/**
 * Finds and loads the project definition in `projectDir`. A config may export a function instead of
 * a Project: it is called with `context`, once per target, for values that differ by tenant.
 */
export async function loadProject(projectDir: string, context: ProjectContext = {}): Promise<LoadedProject> {
  const dir = resolve(projectDir);
  const file = CONFIG_FILES.map((f) => join(dir, f)).find((p) => existsSync(p));
  if (!file) {
    throw new Error(`No project found in ${dir}. Create autessa.config.ts or autessa.yaml (or run "autessa-cdk pull").`);
  }
  if (/\.ya?ml$/.test(file)) {
    const doc = parseYaml(readFileSync(file, 'utf8')) as Record<string, unknown> | null;
    if (!doc || typeof doc !== 'object') throw new Error(`${file} is empty.`);
    return { kind: 'yaml', path: file, doc };
  }
  const mod = await importConfigFile(file, dir);
  let value = (mod as { default?: unknown })?.default ?? mod;
  const stageAware = typeof value === 'function';
  if (stageAware) value = await (value as (c: ProjectContext) => unknown)(context);
  if (!isProject(value)) {
    throw new Error(`${file} must export a Project as its default export (export default project).`);
  }
  return { kind: 'code', path: file, project: value, stageAware };
}

/** Imports a project's TypeScript or JavaScript file. */
export async function importConfigFile(file: string, projectDir: string): Promise<unknown> {
  if (/\.m?ts$/.test(file)) {
    const { createJiti } = await loadJiti(projectDir);
    const alias = selfAlias(projectDir);
    const jiti = createJiti(pathToFileURL(file).href, { interopDefault: true, moduleCache: false, ...(alias ? { alias } : {}) });
    return jiti.import(file);
  }
  return import(pathToFileURL(file).href);
}

/**
 * When the project doesn't have @autessa/cdk installed (a fresh `init`, before `npm install`), its
 * config imports this running copy instead.
 */
function selfAlias(projectDir: string): Record<string, string> | undefined {
  try {
    createRequire(join(projectDir, 'package.json')).resolve('@autessa/cdk');
    return undefined;
  } catch {
    /* not installed in the project */
  }
  let here: string;
  try {
    here = dirname(fileURLToPath(import.meta.url));
  } catch {
    return undefined;
  }
  const entry = [join(here, 'index.ts'), join(here, 'index.js'), join(here, 'index.cjs')].find((f) => existsSync(f));
  return entry ? { '@autessa/cdk': entry } : undefined;
}

/** A real runtime import() that bundlers leave alone. */
const nativeImport = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;

type JitiModule = { createJiti: (id: string, opts?: Record<string, unknown>) => { import(id: string): Promise<unknown> } };

/**
 * Loads the TypeScript loader. Prefers the copy installed in the project (next to the
 * project's @autessa/cdk), so bundled callers such as the GitHub Action work too.
 */
async function loadJiti(projectDir: string): Promise<JitiModule> {
  const req = createRequire(join(projectDir, 'package.json'));
  const candidates: string[] = [];
  try {
    candidates.push(req.resolve('jiti'));
  } catch {
    /* not hoisted */
  }
  try {
    candidates.push(createRequire(req.resolve('@autessa/cdk/package.json')).resolve('jiti'));
  } catch {
    /* sdk not installed in the project */
  }
  for (const c of candidates) {
    try {
      return (await nativeImport(pathToFileURL(c).href)) as JitiModule;
    } catch {
      /* try the next one */
    }
  }
  try {
    return (await import('jiti')) as JitiModule;
  } catch {
    throw new Error('Loading autessa.config.ts needs @autessa/cdk installed in the project. Run "npm install --save-dev @autessa/cdk" (or use autessa.yaml).');
  }
}

// ---------------------------------------------------------------- Stages

/** What this tenant's company is allowed, for the offline checks. The server still enforces the real limit. */
export interface StageLimits {
  /** The company's tool limit, when Autessa has raised it from the default. */
  maxTools?: number;
}

export interface StageDef {
  name: string;
  tenant: string;
  deployKeyEnv?: string;
  variables?: Record<string, string | number | boolean>;
  permissions?: { drift?: 'report' | 'reset' };
  /** Let deploy buy a phone number for this stage (still needs `allowPurchase` / `--allow-purchase`). Default false. */
  allowPhonePurchase?: boolean;
  limits?: StageLimits;
}

export interface FanoutDef {
  name: string;
  tenants: string[];
  /**
   * The variable holding each tenant's deploy key. May contain `{TENANT}`, replaced by each tenant id.
   * Default `AUTESSA_DEPLOY_KEY_<TENANT>` (the tenant id in capitals, `-` as `_`).
   */
  deployKeyEnv?: string;
  variables?: Record<string, string | number | boolean>;
  permissions?: { drift?: 'report' | 'reset' };
  /** Let deploy buy a phone number for these tenants (still needs `allowPurchase` / `--allow-purchase`). Default false. */
  allowPhonePurchase?: boolean;
  limits?: StageLimits;
}

export interface StagesFile {
  stages: StageDef[];
  fanout: FanoutDef[];
}

/** One tenant to deploy into. */
export interface Target {
  /** Stage name sent to the server. For fanout groups, the group name. */
  stage: string;
  /** Display label: `dev`, or `customers/<tenant>` for fanout. */
  label: string;
  tenant: string;
  deployKeyEnv: string | undefined;
  /** The fanout group this target belongs to. Undefined for a stage. */
  fanout?: string | undefined;
  variables: Record<string, string | number | boolean>;
  drift: 'report' | 'reset' | undefined;
  /** The stage's `allowPhonePurchase`, sent with preview and apply. Undefined when the stage doesn't set it. */
  allowPhonePurchase?: boolean | undefined;
  /** The stage's `limits.maxTools`, for the offline checks. Undefined when the stage doesn't set it. */
  maxTools?: number | undefined;
}

function checkLimits(limits: StageLimits | undefined, where: string): void {
  if (limits === undefined || limits === null) return;
  const n = limits.maxTools;
  if (n !== undefined && !(Number.isInteger(n) && n > 0)) throw new Error(`${where}: limits.maxTools must be a whole number above 0, not ${JSON.stringify(n)}.`);
}

export function loadStages(projectDir: string): StagesFile {
  const file = STAGES_FILES.map((f) => join(resolve(projectDir), f)).find((p) => existsSync(p));
  if (!file) return { stages: [], fanout: [] };
  const doc = (parseYaml(readFileSync(file, 'utf8')) ?? {}) as Partial<StagesFile>;
  const stages = Array.isArray(doc.stages) ? doc.stages : [];
  const fanout = Array.isArray(doc.fanout) ? doc.fanout : [];
  for (const s of stages) {
    if (!s?.name || !s.tenant) throw new Error(`Every stage in ${file} needs a name and a tenant.`);
    checkLimits(s.limits, `Stage ${s.name}`);
  }
  for (const f of fanout) {
    if (!f?.name || !Array.isArray(f.tenants) || f.tenants.length === 0) {
      throw new Error(`Every fanout group in ${file} needs a name and a list of tenants.`);
    }
    checkLimits(f.limits, `Fanout group ${f.name}`);
  }
  return { stages, fanout };
}

/**
 * Picks the tenants a command runs against: one stage, or every tenant of a fanout group
 * (optionally just one of them).
 */
export function resolveTargets(stages: StagesFile, sel: { stage?: string; fanout?: string; tenant?: string }): Target[] {
  if (sel.stage && sel.fanout) throw new Error('Use --stage or --fanout, not both.');
  if (sel.fanout) {
    const g = stages.fanout.find((f) => f.name === sel.fanout);
    if (!g) throw new Error(`No fanout group "${sel.fanout}" in autessa.stages.yaml. Known: ${stages.fanout.map((f) => f.name).join(', ') || 'none'}.`);
    const tenants = sel.tenant ? g.tenants.filter((t) => t === sel.tenant) : g.tenants;
    if (sel.tenant && tenants.length === 0) throw new Error(`Tenant ${sel.tenant} is not in fanout group ${g.name}.`);
    return tenants.map((tenant) => ({
      stage: g.name,
      label: `${g.name}/${tenant}`,
      tenant,
      deployKeyEnv: g.deployKeyEnv ? g.deployKeyEnv.replace(/\{TENANT\}/g, tenant) : `${DEFAULT_KEY_ENV}_${tenant.toUpperCase().replace(/-/g, '_')}`,
      fanout: g.name,
      variables: { ...(g.variables ?? {}) },
      drift: g.permissions?.drift,
      ...(typeof g.allowPhonePurchase === 'boolean' ? { allowPhonePurchase: g.allowPhonePurchase } : {}),
      ...(g.limits?.maxTools ? { maxTools: g.limits.maxTools } : {}),
    }));
  }
  if (!sel.stage) {
    const names = stages.stages.map((s) => s.name);
    throw new Error(`Pick a stage with --stage${names.length ? ` (${names.join(', ')})` : ''}, or a fanout group with --fanout.`);
  }
  const s = stages.stages.find((x) => x.name === sel.stage);
  if (!s) {
    throw new Error(`No stage "${sel.stage}" in autessa.stages.yaml. Known: ${stages.stages.map((x) => x.name).join(', ') || 'none'}.`);
  }
  return [
    {
      stage: s.name,
      label: s.name,
      tenant: s.tenant,
      deployKeyEnv: s.deployKeyEnv,
      variables: { ...(s.variables ?? {}) },
      drift: s.permissions?.drift,
      ...(typeof s.allowPhonePurchase === 'boolean' ? { allowPhonePurchase: s.allowPhonePurchase } : {}),
      ...(s.limits?.maxTools ? { maxTools: s.limits.maxTools } : {}),
    },
  ];
}

const ADMIN_CREATES_KEYS = 'A company admin creates deploy keys in Autessa under Settings > Deploy keys.';
/** Words that only appear in a tenant id left as written in a template or the docs (`YOUR_DEV_COMPANY_ID`, `your-tenant-id`). */
const PLACEHOLDER_WORDS = new Set(['your', 'example', 'placeholder', 'changeme', 'todo', 'tbd', 'xxx', 'tenant', 'company']);

/**
 * True when `tenant` is a placeholder rather than a tenant id: empty, in brackets (`<tenant id>`), or with a word such as
 * "your", "tenant" or "company" in it (`YOUR_DEV_COMPANY_ID`, `tn_your_dev_tenant`, `DEV_TENANT_ID`).
 */
export function isPlaceholderTenant(tenant: string): boolean {
  const t = String(tenant ?? '').trim();
  if (!t || /[<>{}[\]\s]/.test(t)) return true;
  return t.toLowerCase().split(/[^a-z0-9]+/).some((word) => PLACEHOLDER_WORDS.has(word));
}

/** How messages name a target: `stage dev (tenant tnDev01)`, or `fanout group customers (tenant tnA)`. */
function describeTarget(t: Target): string {
  return `${t.fanout ? 'fanout group' : 'stage'} ${t.stage} (tenant ${t.tenant})`;
}

/** The key's id (`autessa_deploy:<id>:<secret>`), so a key whose secret was rotated still counts as the same key. */
function keyIdOf(key: string): string {
  const parts = key.trim().split(':');
  return parts.length === 3 && parts[0] === 'autessa_deploy' ? parts[1]! : key.trim();
}

/** Every tenant the stages file names: each stage, and each tenant of each fanout group. */
function everyTarget(stages: StagesFile): Target[] {
  return [
    ...stages.stages.flatMap((s) => resolveTargets(stages, { stage: s.name })),
    ...stages.fanout.flatMap((g) => resolveTargets(stages, { fanout: g.name })),
  ];
}

export interface DeployKeyOptions {
  /**
   * The command runs against this tenant only (`--fanout <group> --tenant <id>`). Only then may a fanout tenant
   * use the explicit key or AUTESSA_DEPLOY_KEY.
   */
  alone?: boolean;
  /**
   * The project's stages file. For a target it names, the tenant must be filled in, and a key that is also the key
   * of another tenant in the file is refused.
   */
  stages?: StagesFile;
}

/**
 * Looks up the deploy key for a target. The key alone decides which tenant a command reads or changes; Autessa
 * doesn't say which tenant a key belongs to. So:
 * - A stage with its own `deployKeyEnv`: that variable, then an explicit key. It never borrows AUTESSA_DEPLOY_KEY.
 * - A stage without one: an explicit key, then AUTESSA_DEPLOY_KEY.
 * - A fanout tenant: only its own variable, as a shared key would send every tenant of the group to the key's one
 *   tenant. With `opts.alone` the explicit key and AUTESSA_DEPLOY_KEY work too.
 * With `opts.stages`, a placeholder tenant, or a key that is also another tenant's, is refused before anything is sent.
 */
export function deployKeyFor(target: Target, env: Record<string, string | undefined>, explicit?: string, opts: DeployKeyOptions = {}): string {
  const listed = opts.stages ? everyTarget(opts.stages) : [];
  const named = listed.some((t) => t.stage === target.stage && String(t.tenant) === String(target.tenant));
  if (named && isPlaceholderTenant(target.tenant)) {
    throw new Error(
      `${target.fanout ? 'Fanout group' : 'Stage'} ${target.stage}: tenant "${target.tenant}" in autessa.stages.yaml is a placeholder. ` +
        'Put the id of the tenant it deploys to in its place (Settings in Autessa shows it).',
    );
  }
  const own = target.deployKeyEnv ? env[target.deployKeyEnv] : undefined;
  if (target.fanout && !own && !opts.alone) {
    throw new Error(
      `No deploy key for ${target.label}: set the ${target.deployKeyEnv} environment variable. Each tenant of fanout group ${target.fanout} ` +
        `needs its own key, because the key picks the tenant. ${DEFAULT_KEY_ENV} and a key passed as deployKey are used only for one tenant ` +
        `at a time (--fanout ${target.fanout} --tenant ${target.tenant}). ${ADMIN_CREATES_KEYS}`,
    );
  }
  // A stage with its own variable doesn't fall back: the shared key may well be another tenant's.
  const mayShare = !target.deployKeyEnv || !!target.fanout;
  const shared = mayShare ? env[DEFAULT_KEY_ENV] : undefined;
  const key = own || explicit || shared;
  if (!key) {
    const where = target.deployKeyEnv ? (mayShare ? `${target.deployKeyEnv} (or ${DEFAULT_KEY_ENV})` : target.deployKeyEnv) : DEFAULT_KEY_ENV;
    const unused = !mayShare && env[DEFAULT_KEY_ENV]
      ? ` ${DEFAULT_KEY_ENV} is set, but it is not used here: the deploy key alone decides which tenant is changed, so a shared key could change another tenant.`
      : '';
    throw new Error(`No deploy key for ${target.label}. Set ${where}.${unused} ${ADMIN_CREATES_KEYS}`);
  }
  if (named) {
    const source = own ? target.deployKeyEnv! : explicit ? 'the deployKey option' : DEFAULT_KEY_ENV;
    for (const other of listed) {
      const otherEnv = other.deployKeyEnv;
      if (String(other.tenant) === String(target.tenant) || !otherEnv || otherEnv === source || otherEnv === DEFAULT_KEY_ENV) continue;
      const theirs = env[otherEnv];
      if (theirs && keyIdOf(theirs) === keyIdOf(key)) {
        throw new Error(
          `The deploy key for ${describeTarget(target)}, from ${source}, is the same key as ${otherEnv}, the key for ${describeTarget(other)}. ` +
            "A deploy key belongs to one tenant, so it can't be right for both. Put each tenant's own key in its variable.",
        );
      }
    }
  }
  return key;
}

// ---------------------------------------------------------------- Variables

/** The one placeholder form the deploy API substitutes: `{{name}}`. */
const TOKEN = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}/g;
const WHOLE = /^\{\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*\}\}$/;
/** Older forms, rewritten to `{{name}}` at build: `{{var.name}}` and `${var.name}`. */
const LEGACY = [/\{\{\s*var\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, /\$\{\s*var\.([A-Za-z_][A-Za-z0-9_]*)\s*\}/g];

const SKIP = new Set(['variables', 'files', 'schemaVersion']);

function mapStrings(x: unknown, f: (s: string) => unknown, top = true): unknown {
  if (typeof x === 'string') return f(x);
  if (Array.isArray(x)) return x.map((v) => mapStrings(v, f, false));
  if (x && typeof x === 'object') {
    return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, top && SKIP.has(k) ? v : mapStrings(v, f, false)]));
  }
  return x;
}

/** Rewrites `{{var.name}}` and `${var.name}` placeholders to `{{name}}`. */
export function normalizePlaceholders<T>(manifest: T): T {
  return mapStrings(manifest, (s) => LEGACY.reduce((acc, re) => acc.replace(re, (_m, name: string) => `{{${name}}}`), s)) as T;
}

/**
 * Fails early when the stage leaves a required variable unset. The server substitutes the values;
 * this only saves a round trip.
 */
export function checkVariables(manifest: ManifestV2, values: Record<string, string | number | boolean>): void {
  const missing = Object.entries(manifest.variables ?? {})
    .filter(([name, v]) => v.required && !(name in values) && (v.defaultValue === undefined || v.defaultValue === null))
    .map(([name]) => name);
  if (missing.length) {
    throw new Error(`Missing values for variable(s): ${missing.join(', ')}. Set them under the stage's "variables" in autessa.stages.yaml.`);
  }
}

/**
 * Replaces `{{name}}` placeholders with the stage's values (or the declared defaults), as the server
 * does at deploy time. For local previews and tests; diff and deploy send placeholders as they are.
 * A string that is only a placeholder takes the value's own type (number, boolean).
 */
export function resolveVariables(manifest: ManifestV2, values: Record<string, string | number | boolean>): ManifestV2 {
  checkVariables(manifest, values);
  const declared = new Map(Object.entries(manifest.variables ?? {}));
  const lookup = (name: string): string | number | boolean | undefined => {
    if (name in values) return values[name];
    const d = declared.get(name);
    return d && d.defaultValue !== undefined && d.defaultValue !== null ? d.defaultValue : undefined;
  };
  return mapStrings(normalizePlaceholders(manifest), (x) => {
    const whole = WHOLE.exec(x);
    if (whole) return lookup(whole[1]!) ?? x;
    return x.replace(TOKEN, (m, name: string) => {
      const v = lookup(name);
      return v === undefined ? m : String(v);
    });
  }) as ManifestV2;
}

export const LISTING_FILES = ['autessa.listing.yaml', 'autessa.listing.yml'];

/** How a published version is released: a private draft, shown to the company, or submitted for review. */
export type ListingRelease = 'draft' | 'company' | 'review';

/** autessa.listing.yaml: the Marketplace listing a stage is published as (`autessa-cdk publish`). */
export interface ListingFile {
  /** The listing's slug: the listing is created the first time, then gets a new version each publish. */
  slug: string;
  name?: string;
  description?: string;
  longDescription?: string;
  tags?: string[];
  /** Cover image: a full https URL, or a key from `autessa marketplace upload-listing-image`. */
  thumbnail?: string;
  /** Screenshots, the same way. */
  screenshots?: string[];
  /** Who the listing is for once reviewed: PUBLIC (default), ORGANIZATION or PARTNER_CLIENTS. */
  audience?: 'PUBLIC' | 'ORGANIZATION' | 'PARTNER_CLIENTS';
}

const SLUG = /^[a-z0-9][a-z0-9-]{1,98}[a-z0-9]$/;
const LISTING_KEYS = new Set(['slug', 'name', 'description', 'longDescription', 'tags', 'thumbnail', 'screenshots', 'audience']);

/** Reads autessa.listing.yaml from the project folder. Throws when it is missing or invalid. */
export function loadListing(projectDir: string): ListingFile {
  const file = LISTING_FILES.map((f) => join(resolve(projectDir), f)).find((p) => existsSync(p));
  if (!file) throw new Error(`No autessa.listing.yaml in ${resolve(projectDir)}. Add one with at least a slug and a name to publish to the Marketplace.`);
  const doc = (parseYaml(readFileSync(file, 'utf8')) ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(doc)) {
    if (!LISTING_KEYS.has(k)) throw new Error(`${file}: unknown field "${k}" (fields: ${[...LISTING_KEYS].join(', ')}).`);
  }
  const listing = doc as unknown as ListingFile;
  if (typeof listing.slug !== 'string' || !SLUG.test(listing.slug)) {
    throw new Error(`${file}: slug must be 3 to 100 lowercase letters, digits and dashes, starting and ending with a letter or digit.`);
  }
  for (const k of ['tags', 'screenshots'] as const) {
    const v = listing[k];
    if (v !== undefined && !(Array.isArray(v) && v.every((x) => typeof x === 'string'))) throw new Error(`${file}: ${k} must be a list of strings.`);
  }
  if (listing.audience !== undefined && !['PUBLIC', 'ORGANIZATION', 'PARTNER_CLIENTS'].includes(listing.audience)) {
    throw new Error(`${file}: audience must be PUBLIC, ORGANIZATION or PARTNER_CLIENTS.`);
  }
  return listing;
}

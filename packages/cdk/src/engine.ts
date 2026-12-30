import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { stringify as toYaml } from 'yaml';
import {
  AutessaClient,
  AutessaError,
  extraHeadersFromEnv,
  mergeHeaders,
  pollUntil,
  randomUUID,
  type DeploymentResponse,
  type DeployExportResponse,
  type FilesResponse,
  type PreviewResponse,
  type ManifestV2,
  type PollOptions,
} from '@autessa/core';
import { CONFIG_FILES, checkVariables, deployKeyFor, loadListing, loadProject, loadStages, resolveTargets, TENANT_HEADER, type ListingFile, type ListingRelease, type ProjectContext, type Target } from './config';
import { summarize, type DiffSummary, type RemovalPreview } from './diff';
import { setStrictShake } from './shake';
import { beforeDeploy } from './harness/tests';
import { hashBytes, projectToManifest, writeBuildOutput, yamlToManifest, type BuildFile, type BuildResult } from './build';

export interface EngineOptions {
  /** The project folder. Default the current directory. */
  projectDir?: string;
  stage?: string;
  fanout?: string;
  /** With fanout: only this tenant. */
  tenant?: string;
  /**
   * Deploy key to use when the stage's env var is not set. Not used for a fanout group's tenants unless
   * `tenant` picks one of them: each tenant needs its own key, because the key picks the tenant.
   */
  deployKey?: string;
  baseUrl?: string;
  /** Delete resources that were removed from the project. */
  prune?: boolean;
  skipBuild?: boolean;
  /** Environment to read deploy keys from. Default `process.env`. */
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  poll?: PollOptions;
  /** deploy: apply even when a change widens access (default false: deploy refuses). */
  allowWiden?: boolean;
  /**
   * deploy: apply even when a change costs money (today only buying a phone number; default
   * false: deploy refuses with PurchaseNotAllowedError). The stage must also set
   * `allowPhonePurchase: true` for the server to buy.
   */
  allowPurchase?: boolean;
  /**
   * deploy: take over resources already in the tenant under the project's names (default false:
   * deploy refuses with AdoptNotAllowedError). The project's version replaces them.
   */
  adopt?: boolean;
  /** deploy: delete the columns the project dropped, with their data (default false: deploy refuses with DestructiveNotAllowedError). */
  allowDestructive?: boolean;
  /**
   * Where this deploy comes from, shown on the tenant's Deployments page. Default: `GITHUB_ACTION` when
   * `GITHUB_ACTIONS` is `true` in the environment (with the repo, commit and run link), else `CLI`.
   * A library caller can say `API`. The server ignores anything else, and only its own runner can say PIPELINE.
   */
  source?: 'CLI' | 'GITHUB_ACTION' | 'API';
  /** deploy: don't run the offline checks first (default false: deploy refuses with ChecksFailedError). */
  skipChecks?: boolean;
  /** diff: throw a WidensAccessError when a change widens access. */
  failOnWiden?: boolean;
}

/** Raised when a change widens access and the caller didn't allow it (`allowWiden` / `failOnWiden`). */
export class WidensAccessError extends AutessaError {
  readonly previews: TargetPreview[];
  constructor(previews: TargetPreview[], action: 'deploy' | 'diff') {
    const which = previews.filter((p) => p.summary.widens > 0).map((p) => p.target.label);
    super({
      status: 0,
      code: 'widens_access',
      message:
        action === 'deploy'
          ? `Not deployed: this deploy widens access on ${which.join(', ')}. Review the diff, then deploy with --allow-widen (allowWiden: true).`
          : `This deploy would widen access on ${which.join(', ')}.`,
    });
    this.previews = previews;
  }
}

/**
 * Raised by deploy when a change costs money (marked `WILL PURCHASE`, for example buying a
 * phone number) and the caller didn't pass `allowPurchase` (`--allow-purchase`).
 */
export class PurchaseNotAllowedError extends AutessaError {
  readonly previews: TargetPreview[];
  constructor(previews: TargetPreview[]) {
    const which = previews.filter((p) => p.summary.purchases > 0).map((p) => p.target.label);
    super({
      status: 0,
      code: 'purchase_not_allowed',
      message: `Not deployed: this deploy will purchase on ${which.join(', ')} (marked WILL PURCHASE). Review the diff, then deploy with --allow-purchase (allowPurchase: true).`,
    });
    this.previews = previews;
  }
}

/** Raised by deploy when a change takes over an existing resource (marked ADOPT) and the caller didn't pass `adopt` (`--adopt`). */
export class AdoptNotAllowedError extends AutessaError {
  readonly previews: TargetPreview[];
  constructor(previews: TargetPreview[]) {
    const which = previews.filter((p) => p.summary.adopts > 0).map((p) => p.target.label);
    super({
      status: 0,
      code: 'adopt_not_allowed',
      message: `Not deployed: this deploy takes over existing resources on ${which.join(', ')} (marked ADOPT), and the project's version replaces them. Review the diff, then deploy with --adopt (adopt: true).`,
    });
    this.previews = previews;
  }
}

/** Raised by deploy when a change deletes data (marked DELETES DATA) and the caller didn't pass `allowDestructive` (`--allow-destructive`). */
export class DestructiveNotAllowedError extends AutessaError {
  readonly previews: TargetPreview[];
  constructor(previews: TargetPreview[]) {
    const which = previews.filter((p) => p.summary.destructive > 0).map((p) => p.target.label);
    super({
      status: 0,
      code: 'destructive_not_allowed',
      message: `Not deployed: this deploy deletes columns and their data on ${which.join(', ')} (marked DELETES DATA). Review the diff, then deploy with --allow-destructive (allowDestructive: true).`,
    });
    this.previews = previews;
  }
}

/** Raised by deploy when the offline checks find a problem, before anything is sent. */
export class ChecksFailedError extends AutessaError {
  readonly report: string;
  constructor(report: string) {
    super({ status: 0, code: 'checks_failed', message: 'Not deployed: the offline checks found problems.' });
    this.report = report;
  }
}

export interface TargetPreview {
  target: Target;
  preview: PreviewResponse;
  summary: DiffSummary;
}

export interface TargetDeploy extends TargetPreview {
  deployment: DeploymentResponse;
  /**
   * After a deployment that SUCCEEDED: the agents (logicalIds) that must be published again to run the tools this
   * deploy created or updated. See {@link agentsToRepublish}. Empty otherwise.
   */
  agentsToRepublish: string[];
}

type DeployChange = NonNullable<PreviewResponse['changes']>[number];

const kindIs = (c: DeployChange, kind: 'tool' | 'agent'): boolean => (c.kind ?? '').toLowerCase().replace(/s$/, '') === kind;
const applied = (c: DeployChange): boolean => c.action === 'CREATE' || c.action === 'UPDATE';

/**
 * The agents a deploy leaves running old copies of their tools. A published agent keeps its own copy of each tool it
 * uses (script, description and arguments), taken when the agent is published. A deploy that changes a tool but not
 * the agent leaves the published agent on the old tool, and the server rewrites a tool that names other resources
 * after the agents it updated were published. So every agent that the deploy updated, or that uses a tool the deploy
 * created or updated, needs to be published again. One that the deploy created never was published, so it isn't named.
 * Returns their logicalIds, in manifest order.
 */
export function agentsToRepublish(manifest: unknown, changes: readonly DeployChange[]): string[] {
  const tools = new Set(changes.filter((c) => kindIs(c, 'tool') && applied(c)).map((c) => c.logicalId));
  const agents = new Set(changes.filter((c) => kindIs(c, 'agent') && applied(c)).map((c) => c.logicalId));
  const created = new Set(changes.filter((c) => kindIs(c, 'agent') && c.action === 'CREATE').map((c) => c.logicalId));
  const listed = ((manifest as { resources?: { agents?: Array<{ logicalId?: string; toolRefs?: string[] }> } } | undefined)?.resources?.agents ?? []);
  return listed
    .filter((a) => a.logicalId && !created.has(a.logicalId) && (agents.has(a.logicalId) || (a.toolRefs ?? []).some((t) => tools.has(t))))
    .map((a) => a.logicalId!);
}

/** Where a deploy comes from, as the X-Autessa-Deploy-Source and -Context headers. Never a secret: names and links only. */
export function deploySourceHeaders(opts: Pick<EngineOptions, 'source' | 'env'>): Record<string, string> {
  const env = opts.env ?? process.env;
  const inAction = env['GITHUB_ACTIONS'] === 'true';
  const source = opts.source ?? (inAction ? 'GITHUB_ACTION' : 'CLI');
  const headers: Record<string, string> = { 'X-Autessa-Deploy-Source': source };
  if (source === 'GITHUB_ACTION' && inAction) {
    const repo = env['GITHUB_REPOSITORY'];
    const server = (env['GITHUB_SERVER_URL'] ?? 'https://github.com').replace(/\/+$/, '');
    const context: Record<string, string> = {};
    if (repo) context['repo'] = repo;
    if (env['GITHUB_REF']) context['ref'] = env['GITHUB_REF'];
    if (env['GITHUB_SHA']) context['sha'] = env['GITHUB_SHA'];
    if (env['GITHUB_ACTOR']) context['actor'] = env['GITHUB_ACTOR'];
    if (repo && env['GITHUB_RUN_ID'] && /^https:\/\//.test(server)) context['runUrl'] = `${server}/${repo}/actions/runs/${env['GITHUB_RUN_ID']}`;
    const json = JSON.stringify(context);
    if (json !== '{}' && json.length <= 2048) headers['X-Autessa-Deploy-Context'] = json;
  }
  return headers;
}

/**
 * A client with the target's deploy key. Its checks (see deployKeyFor) run here, before anything is sent. Every
 * request names the target's tenant, so a key for another tenant is refused instead of changing that tenant.
 * `alone`: the command runs against this target only, so a fanout tenant may use the shared key.
 */
function clientFor(target: Target, opts: EngineOptions, alone = false): AutessaClient {
  return new AutessaClient({
    apiKey: deployKeyFor(target, opts.env ?? process.env, opts.deployKey, { alone, stages: loadStages(opts.projectDir ?? '.') }),
    feature: 'deploy',
    headers: mergeHeaders(extraHeadersFromEnv(opts.env ?? process.env), { [TENANT_HEADER]: target.tenant }),
    ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    timeoutMs: 120_000,
  });
}

function targetsOf(opts: EngineOptions): Target[] {
  return resolveTargets(loadStages(opts.projectDir ?? '.'), {
    ...(opts.stage ? { stage: opts.stage } : {}),
    ...(opts.fanout ? { fanout: opts.fanout } : {}),
    ...(opts.tenant ? { tenant: opts.tenant } : {}),
  });
}

/** A client for each target, with its deploy key. A missing key fails here, before anything is sent to any tenant. */
function clientsFor(targets: Target[], opts: EngineOptions): Array<{ target: Target; client: AutessaClient }> {
  return targets.map((target) => ({ target, client: clientFor(target, opts, targets.length === 1) }));
}

/** The stage a config function builds for: the given target, else the stage named in the options. */
function contextOf(opts: EngineOptions, target?: Target): ProjectContext {
  const t = target ?? (opts.stage || opts.fanout ? targetsOf(opts)[0] : undefined);
  return t ? { stage: t.stage, tenant: t.tenant, variables: t.variables } : {};
}

/** Builds the manifest and files and writes them to `.autessa/`. */
export async function build(opts: EngineOptions = {}, target?: Target): Promise<BuildResult> {
  const projectDir = resolve(opts.projectDir ?? '.');
  const loaded = await loadProject(projectDir, contextOf(opts, target));
  const buildOpts = { ...(opts.skipBuild ? { skipBuild: true } : {}), ...(opts.log ? { log: opts.log } : {}) };
  const { manifest, files, warnings } =
    loaded.kind === 'code' ? projectToManifest(loaded.project, projectDir, buildOpts) : yamlToManifest(loaded.doc, projectDir, buildOpts);
  const outDir = writeBuildOutput(projectDir, manifest, files);
  return { manifest, files, outDir, warnings, stageAware: loaded.kind === 'code' && loaded.stageAware };
}

/** One build for all targets, or one per target when the config builds per stage. */
function buildFor(opts: EngineOptions, given?: BuildResult): (target: Target) => Promise<BuildResult> {
  let shared = given;
  return async (target) => {
    if (shared && !shared.stageAware) return shared;
    shared = await build(opts, target);
    return shared;
  };
}

const MAX_BATCH_BYTES = 8 * 1024 * 1024;
const MAX_BATCH_FILES = 50;

/** Uploads the files the server does not have yet. Returns how many were sent. */
export async function uploadFiles(client: AutessaClient, files: BuildFile[]): Promise<number> {
  const unique = [...new Map(files.map((f) => [f.hash, f])).values()];
  if (unique.length === 0) return 0;
  const missing = new Set<string>();
  for (let i = 0; i < unique.length; i += 100) {
    const hashes = unique.slice(i, i + 100).map((f) => f.hash);
    const res = await client.get<FilesResponse>('/clients/deploy/files/missing', { hashes });
    // The ones it still needs. Older servers call the list {hashes}.
    for (const h of res.missing ?? res.hashes ?? []) missing.add(h);
  }
  const todo = unique.filter((f) => missing.has(f.hash));
  let batch: BuildFile[] = [];
  let bytes = 0;
  const send = async (): Promise<void> => {
    if (!batch.length) return;
    const form = new FormData();
    for (const f of batch) {
      const name = f.path.split('/').pop() || 'file';
      form.append(f.hash, new Blob([readFileSync(f.absPath)], { type: f.contentType ?? 'application/octet-stream' }), name);
    }
    await client.request<FilesResponse>({ method: 'POST', path: '/clients/deploy/files', rawBody: form });
    batch = [];
    bytes = 0;
  };
  for (const f of todo) {
    const size = f.size ?? 0;
    if (batch.length && (bytes + size > MAX_BATCH_BYTES || batch.length >= MAX_BATCH_FILES)) await send();
    batch.push(f);
    bytes += size;
  }
  await send();
  return todo.length;
}

/** Manifests up to this size go inline; larger ones are uploaded as manifest.json and sent by hash. */
export const MAX_INLINE_MANIFEST_BYTES = 4 * 1024 * 1024;

/**
 * The manifest part of a preview/apply body: the manifest inline, or (above 4 MB) the hash of
 * an uploaded manifest.json. Placeholders (`{{name}}`) stay as they are: the server substitutes
 * the stage's `variables`.
 */
async function manifestPart(client: AutessaClient, s: BuildResult): Promise<Record<string, unknown>> {
  const bytes = new TextEncoder().encode(JSON.stringify(s.manifest));
  if (bytes.byteLength <= MAX_INLINE_MANIFEST_BYTES) return { manifest: s.manifest };
  const absPath = join(s.outDir, 'manifest.json');
  const onDisk = readFileSync(absPath);
  const hash = hashBytes(onDisk);
  await uploadFiles(client, [{ path: 'manifest.json', hash, size: onDisk.byteLength, contentType: 'application/json', absPath }]);
  return { manifestHash: hash };
}

/** The preview/apply body. A missing required variable fails here, before any call. */
async function stageBody(client: AutessaClient, target: Target, s: BuildResult, opts: EngineOptions): Promise<Record<string, unknown>> {
  checkVariables(s.manifest, target.variables);
  return {
    ...(await manifestPart(client, s)),
    stage: target.stage,
    prune: !!opts.prune,
    ...(opts.adopt ? { adopt: true } : {}),
    ...(opts.allowDestructive ? { allowDestructive: true } : {}),
    ...(Object.keys(target.variables).length ? { variables: target.variables } : {}),
    ...(target.drift ? { permissionDrift: target.drift.toUpperCase() } : {}),
    ...(typeof target.allowPhonePurchase === 'boolean' ? { allowPhonePurchase: target.allowPhonePurchase } : {}),
  };
}

/** Server-side preview for each target: creates, updates, deletes and permission changes. */
export async function diff(opts: EngineOptions = {}, buildResult?: BuildResult): Promise<TargetPreview[]> {
  const buildTarget = buildFor(opts, buildResult);
  const out: TargetPreview[] = [];
  for (const { target, client } of clientsFor(targetsOf(opts), opts)) {
    const s = await buildTarget(target);
    await uploadFiles(client, s.files);
    const preview = await client.post<PreviewResponse>('/clients/deploy/preview', await stageBody(client, target, s, opts));
    out.push({ target, preview, summary: summarize(preview) });
  }
  if (opts.failOnWiden && out.some((p) => p.summary.widens > 0)) throw new WidensAccessError(out, 'diff');
  return out;
}

const DONE = new Set(['SUCCEEDED', 'FAILED', 'ROLLED_BACK']);

async function waitForDeployment(client: AutessaClient, id: string, poll?: PollOptions): Promise<DeploymentResponse> {
  return pollUntil(
    () => client.get<DeploymentResponse>(`/clients/deploy/deployments/${encodeURIComponent(id)}`),
    (d) => DONE.has(d.status ?? ''),
    { intervalMs: 2000, timeoutMs: 30 * 60_000, ...poll },
    `deployment ${id}`,
  );
}

/**
 * Applies the project to each target: previews every target first and refuses (WidensAccessError)
 * when any change widens access, unless `allowWiden`, (PurchaseNotAllowedError) when any change
 * costs money, unless `allowPurchase`, (AdoptNotAllowedError) when any change takes over an
 * existing resource, unless `adopt`, and (DestructiveNotAllowedError) when any change deletes
 * data, unless `allowDestructive`. Then applies (matched on logicalId, draft to
 * published) one target at a time and waits for each deployment. Stops at the first failed target.
 */
export async function deploy(opts: EngineOptions = {}): Promise<TargetDeploy[]> {
  // A tool script that can't be shaken refuses the deploy instead of shipping whole (shakeScript).
  const wasStrict = setStrictShake(true);
  try {
    return await deployStrict(opts);
  } finally {
    setStrictShake(wasStrict);
  }
}

async function deployStrict(opts: EngineOptions): Promise<TargetDeploy[]> {
  const targets = targetsOf(opts);
  if (!opts.skipChecks) {
    for (const target of targets) {
      const checked = await beforeDeploy({ projectDir: resolve(opts.projectDir ?? '.'), context: { stage: target.stage, tenant: target.tenant, variables: target.variables }, ...(target.maxTools ? { maxTools: target.maxTools } : {}) });
      if (checked.errors.length) throw new ChecksFailedError(checked.report);
    }
  }
  const clients = clientsFor(targets, opts);
  const buildTarget = buildFor(opts);
  const planned: Array<TargetPreview & { client: AutessaClient; body: Record<string, unknown>; manifest: unknown }> = [];
  for (const { target, client } of clients) {
    const s = await buildTarget(target);
    await uploadFiles(client, s.files);
    const body = await stageBody(client, target, s, opts);
    const preview = await client.post<PreviewResponse>('/clients/deploy/preview', body);
    planned.push({ target, preview, summary: summarize(preview), client, body, manifest: s.manifest });
  }
  if (!opts.allowWiden && planned.some((p) => p.summary.widens > 0)) {
    throw new WidensAccessError(planned.map(({ target, preview, summary }) => ({ target, preview, summary })), 'deploy');
  }
  if (!opts.allowPurchase && planned.some((p) => p.summary.purchases > 0)) {
    throw new PurchaseNotAllowedError(planned.map(({ target, preview, summary }) => ({ target, preview, summary })));
  }
  if (!opts.adopt && planned.some((p) => p.summary.adopts > 0)) {
    throw new AdoptNotAllowedError(planned.map(({ target, preview, summary }) => ({ target, preview, summary })));
  }
  if (!opts.allowDestructive && planned.some((p) => p.summary.destructive > 0)) {
    throw new DestructiveNotAllowedError(planned.map(({ target, preview, summary }) => ({ target, preview, summary })));
  }
  const out: TargetDeploy[] = [];
  for (const { target, preview, summary, client, body, manifest } of planned) {
    const idempotencyKey = await randomUUID();
    const started = await client.request<DeploymentResponse>({
      method: 'POST',
      path: '/clients/deploy/apply',
      body: { ...body, idempotencyKey },
      idempotencyKey,
      headers: deploySourceHeaders(opts),
    });
    if (!started.deploymentId) throw new AutessaError({ status: 0, code: 'invalid_response', message: 'The server did not return a deploymentId.' });
    opts.log?.(`${target.label}: deployment ${started.deploymentId} started`);
    const deployment = await waitForDeployment(client, started.deploymentId, opts.poll);
    const republish = deployment.status === 'SUCCEEDED' ? agentsToRepublish(manifest, deployment.changes ?? preview.changes ?? []) : [];
    if (republish.length) opts.log?.(`${target.label}: publish again to run the changed tools: ${republish.join(', ')}`);
    out.push({ target, preview, summary, deployment, agentsToRepublish: republish });
    if (deployment.status !== 'SUCCEEDED') break;
  }
  return out;
}

/**
 * The project's name, as its manifest says it. The server keeps each project's deployments per stage, so a rollback
 * names the project: two projects can deploy under the same stage name. Undefined when the project can't be loaded
 * (the server then rolls back the stage's only project).
 */
async function projectNameOf(opts: EngineOptions, target: Target): Promise<string | undefined> {
  try {
    const loaded = await loadProject(resolve(opts.projectDir ?? '.'), contextOf(opts, target));
    if (loaded.kind === 'code') return loaded.project.name;
    const d = loaded.doc;
    return (d['name'] as string | undefined) ?? (d['project'] as string | undefined) ?? (d['metadata'] as { name?: string } | undefined)?.name;
  } catch {
    return undefined;
  }
}

/** Rolls each target back to its previous deployment (or `to`). */
export async function rollback(opts: EngineOptions & { to?: string } = {}): Promise<Array<{ target: Target; deployment: DeploymentResponse }>> {
  const out: Array<{ target: Target; deployment: DeploymentResponse }> = [];
  for (const { target, client } of clientsFor(targetsOf(opts), opts)) {
    const project = await projectNameOf(opts, target);
    const body = { stage: target.stage, ...(project ? { project } : {}), ...(opts.to ? { toDeploymentId: opts.to } : {}) };
    const started = await client.post<DeploymentResponse>('/clients/deploy/rollback', body, { headers: deploySourceHeaders(opts) });
    if (!started.deploymentId) throw new AutessaError({ status: 0, code: 'invalid_response', message: 'The server did not return a deploymentId.' });
    out.push({ target, deployment: await waitForDeployment(client, started.deploymentId, opts.poll) });
  }
  return out;
}

export interface RemoveOptions extends EngineOptions {
  /** The project to remove. Default: the name of the project in `projectDir`. */
  project?: string;
  /** Also revoke the company's deploy keys that deploy only this project. Default false. */
  revokeDeployKeys?: boolean;
}

export interface TargetRemovalPreview {
  target: Target;
  /** The project's name, as the server knows it. A removal is confirmed by typing it. */
  project: string;
  preview: RemovalPreview;
}

export interface TargetRemoval extends TargetRemovalPreview {
  /** The removal, followed until it ended. Absent where there was nothing to remove. */
  deployment?: DeploymentResponse;
}

/** Raised by `remove` when `confirm` isn't the project's name. Nothing was removed. */
export class RemoveNotConfirmedError extends AutessaError {
  constructor(project: string, confirm: string | undefined) {
    super({
      status: 0,
      code: 'remove_not_confirmed',
      message: confirm
        ? `Not removed: "${confirm}" isn't the project's name. Type ${project} exactly to remove it.`
        : `Not removed: type the project's name (${project}) to confirm, or pass --confirm ${project}.`,
    });
  }
}

async function removeTargetsOf(opts: RemoveOptions): Promise<Array<{ target: Target; client: AutessaClient; project: string }>> {
  const out: Array<{ target: Target; client: AutessaClient; project: string }> = [];
  for (const { target, client } of clientsFor(targetsOf(opts), opts)) {
    const project = opts.project ?? (await projectNameOf(opts, target));
    if (!project) {
      throw new AutessaError({ status: 0, code: 'usage', message: "Name the project to remove: run remove in the project's folder, or pass --project-name <name>." });
    }
    out.push({ target, client, project });
  }
  return out;
}

/**
 * What removing the whole project from each target would do: every resource it owns there and what happens to it, with
 * the rows each table holds. Changes nothing. Needs a deploy key with "Preview changes" or "Deploy".
 */
export async function removePreview(opts: RemoveOptions = {}): Promise<TargetRemovalPreview[]> {
  const out: TargetRemovalPreview[] = [];
  for (const { target, client, project } of await removeTargetsOf(opts)) {
    const preview = await client.post<RemovalPreview>('/clients/deploy/remove/preview', {
      project,
      stage: target.stage,
      ...(opts.revokeDeployKeys ? { revokeDeployKeys: true } : {}),
    });
    out.push({ target, project: preview.project ?? project, preview });
  }
  return out;
}

/**
 * Removes the whole project from each target, exactly as previewed: tables are deleted with every row in them, and what
 * the project adopted or shares is released, not deleted. `confirm` must be the project's name. Pass the `previews` the
 * person checked: each removal sends its preview's fingerprint, so a removal that would now do anything else is refused
 * (preview again). Without them, it previews first. Follows each removal until it ends and stops at the first that
 * doesn't succeed. Needs a deploy key with "Deploy".
 */
export async function remove(opts: RemoveOptions & { confirm: string }, previews?: TargetRemovalPreview[]): Promise<TargetRemoval[]> {
  const planned = previews ?? (await removePreview(opts));
  for (const p of planned) {
    if (opts.confirm?.trim() !== p.project) throw new RemoveNotConfirmedError(p.project, opts.confirm?.trim() || undefined);
  }
  const clients = new Map(clientsFor(planned.map((p) => p.target), opts).map((c) => [c.target, c.client]));
  const out: TargetRemoval[] = [];
  for (const p of planned) {
    if (p.preview.nothingToRemove) {
      out.push(p);
      continue;
    }
    if (!p.preview.fingerprint) throw new AutessaError({ status: 0, code: 'invalid_response', message: 'The removal preview has no fingerprint, so nothing was removed. Preview again.' });
    const client = clients.get(p.target)!;
    const started = await client.post<DeploymentResponse>(
      '/clients/deploy/remove',
      { project: p.project, stage: p.target.stage, confirm: opts.confirm.trim(), fingerprint: p.preview.fingerprint, ...(opts.revokeDeployKeys ? { revokeDeployKeys: true } : {}) },
      { headers: deploySourceHeaders(opts) },
    );
    if (!started.deploymentId) throw new AutessaError({ status: 0, code: 'invalid_response', message: 'The server did not return a deploymentId.' });
    opts.log?.(`${p.target.label}: removal ${started.deploymentId} started`);
    const deployment = await waitForDeployment(client, started.deploymentId, opts.poll);
    out.push({ ...p, deployment });
    if (deployment.status !== 'SUCCEEDED') break;
  }
  return out;
}

/** Recent deployments for each target. */
export async function deployments(opts: EngineOptions & { limit?: number } = {}): Promise<Array<{ target: Target; deployments: DeploymentResponse[] }>> {
  const out: Array<{ target: Target; deployments: DeploymentResponse[] }> = [];
  for (const { target, client } of clientsFor(targetsOf(opts), opts)) {
    const list = await client
      .paginate<DeploymentResponse>({ method: 'GET', path: '/clients/deploy/deployments', query: { stage: target.stage, limit: Math.min(opts.limit ?? 20, 100) } }, { kind: 'cursor', itemsKey: 'items' })
      .toArray({ max: opts.limit ?? 20 });
    out.push({ target, deployments: list });
  }
  return out;
}

export interface PublishOptions extends EngineOptions {
  /** Semantic version, e.g. 1.2.0. Publishing a version the listing already has changes nothing. Default: 1.0.0, then the next patch. */
  version?: string;
  changelog?: string;
  /** draft (default): private to the company's listing editors; company: shown to the company; review: submitted for review. */
  release?: ListingRelease;
  /** Notes for the reviewers (release review). */
  notes?: string;
  /** The listing; default autessa.listing.yaml in the project folder. */
  listing?: ListingFile;
}

export interface PublishResponse {
  templateId?: string;
  slug?: string;
  version?: string;
  created?: boolean;
  unchanged?: boolean;
  release?: string;
  reviewStatus?: string;
  deploymentId?: string;
  resourceCount?: number;
  warnings?: string[];
}

const RELEASES: readonly ListingRelease[] = ['draft', 'company', 'review'];

/**
 * Publishes what a stage has deployed as a version of the company's Marketplace listing (autessa.listing.yaml): the
 * listing is created the first time, then gets a new version each time. Needs the stage's deploy key with the
 * MARKETPLACE_PUBLISH scope. One stage only: a fanout group is many tenants, and a listing comes from one.
 */
export async function publish(opts: PublishOptions = {}): Promise<{ target: Target; result: PublishResponse }> {
  if (opts.fanout || !opts.stage) throw new Error('publish takes one --stage (the stage whose last deploy becomes the listing version).');
  if (opts.release !== undefined && !RELEASES.includes(opts.release)) throw new Error(`release must be draft, company or review, not "${opts.release}".`);
  if (opts.version !== undefined && !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(opts.version)) throw new Error(`version must look like 1.2.0, not "${opts.version}".`);
  const listing = opts.listing ?? loadListing(opts.projectDir ?? '.');
  const [{ target, client }] = clientsFor(targetsOf(opts), opts) as [{ target: Target; client: AutessaClient }];
  const project = await projectNameOf(opts, target);
  const body = {
    stage: target.stage,
    ...(project ? { project } : {}),
    slug: listing.slug,
    ...(listing.name !== undefined ? { name: listing.name } : {}),
    ...(listing.description !== undefined ? { description: listing.description } : {}),
    ...(listing.longDescription !== undefined ? { longDescription: listing.longDescription } : {}),
    ...(listing.tags !== undefined ? { tags: listing.tags } : {}),
    ...(listing.thumbnail !== undefined ? { thumbnailUrl: listing.thumbnail } : {}),
    ...(listing.screenshots !== undefined ? { previewImageUrls: listing.screenshots } : {}),
    ...(listing.audience !== undefined ? { audience: listing.audience } : {}),
    ...(opts.version ? { version: opts.version } : {}),
    ...(opts.changelog ? { changelog: opts.changelog } : {}),
    release: (opts.release ?? 'draft').toUpperCase(),
    ...(opts.notes ? { submissionNotes: opts.notes } : {}),
  };
  opts.log?.(`publish ${target.label} as ${listing.slug}${opts.version ? ` ${opts.version}` : ''}`);
  const result = await client.post<PublishResponse>('/clients/deploy/marketplace/publish', body, { headers: deploySourceHeaders(opts) });
  return { target, result };
}

export interface PullOptions extends EngineOptions {
  /** Only these logicalIds or kinds (`tables`, `tools`, ...), and what they depend on. Default everything. */
  resources?: string[];
  /** What to include. Default source and apps. */
  include?: Array<'source' | 'apps'>;
  /** Overwrite existing project files. */
  force?: boolean;
}

export interface PullResult {
  configPath: string;
  written: string[];
}

/** Export files as the server lists them: a project path, a content hash and a presigned download link. */
export type ExportedFile = { path?: string; hash?: string; url?: string };

/** Where an export file goes in the project. Refuses a path outside it. */
export function exportDestination(projectDir: string, path: string): string {
  const dest = resolve(projectDir, path);
  const rel = relative(projectDir, dest);
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`Refusing to write outside the project: ${path}`);
  return dest;
}

/**
 * Downloads the export's files into the project. Download links are presigned, so no Authorization header.
 * A file already there is skipped unless `force`. Returns the paths written.
 */
export async function downloadExportFiles(
  files: ExportedFile[],
  projectDir: string,
  opts: { force?: boolean; fetch?: typeof fetch; log?: (line: string) => void } = {},
): Promise<string[]> {
  const written: string[] = [];
  const fetchFn = opts.fetch ?? globalThis.fetch;
  for (const f of files) {
    if (!f.path || !f.url) continue;
    const dest = exportDestination(projectDir, f.path);
    if (existsSync(dest) && !opts.force) {
      opts.log?.(`  skip ${f.path} (exists; use --force to overwrite)`);
      continue;
    }
    const r = await fetchFn(f.url);
    if (!r.ok) throw new AutessaError({ status: r.status, code: 'download_failed', message: `Could not download ${f.path} (${r.status}).` });
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, new Uint8Array(await r.arrayBuffer()));
    written.push(f.path);
  }
  return written;
}

/**
 * The project document (autessa.yaml) for an exported manifest. Apps whose files were written to
 * apps/<logicalId>/ are deployed from that folder next time.
 */
export function exportedProjectDoc(manifest: Record<string, unknown>, written: string[], fallbackName = 'pulled-project'): Record<string, unknown> {
  const { files: _files, schemaVersion: _sv, ...rest } = manifest;
  const pulledApps = ((rest as { apps?: Array<Record<string, unknown>> }).apps ?? []).map((a) => {
    const dir = `apps/${String(a['logicalId'])}`;
    if (!written.some((p) => p.startsWith(`${dir}/`))) return a;
    const { files: _f, ...app } = a;
    return { ...app, dir };
  });
  const meta = manifest['metadata'] as { name?: string } | undefined;
  return { name: (manifest['project'] as string | undefined) ?? meta?.name ?? fallbackName, ...rest, ...(pulledApps.length ? { apps: pulledApps } : {}) };
}

/** Exports a tenant into project files: autessa.yaml plus tool sources and app files. */
export async function pull(opts: PullOptions = {}): Promise<PullResult> {
  const projectDir = resolve(opts.projectDir ?? '.');
  const targets = targetsOf(opts);
  if (targets.length !== 1) throw new Error('pull works on one tenant at a time. Use --stage, or --fanout with --tenant.');
  const target = targets[0]!;
  const client = clientFor(target, opts, true);
  const res = await client.get<DeployExportResponse>('/clients/deploy/export', {
    resources: opts.resources?.length ? opts.resources : undefined,
    include: (opts.include ?? ['source', 'apps']).join(','),
    // So what comes back carries the logicalIds this stage deployed.
    stage: target.stage,
  });
  if (!res.manifest) throw new AutessaError({ status: 0, code: 'invalid_response', message: 'The export had no manifest.' });

  const existing = CONFIG_FILES.find((f) => existsSync(join(projectDir, f)));
  const configPath = join(projectDir, existing && !opts.force ? 'autessa.pulled.yaml' : 'autessa.yaml');
  const written = await downloadExportFiles(res.files ?? [], projectDir, {
    ...(opts.force ? { force: true } : {}),
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.log ? { log: opts.log } : {}),
  });
  const doc = exportedProjectDoc(res.manifest as Record<string, unknown>, written);
  writeFileSync(configPath, `# Pulled from tenant ${target.tenant} (stage ${target.label}).\n${toYaml(doc)}`);
  return { configPath, written };
}

/** The client for one target, with its deploy key. For commands that build their own target. */
export function deployClient(target: Target, opts: EngineOptions): AutessaClient {
  return clientFor(target, opts);
}

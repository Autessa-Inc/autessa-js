import { AutessaError, VERSION } from '@autessa/core';
import { renderDiff, renderOutcome, renderRemoval } from './diff';
import { resolve } from 'node:path';
import { formatToolCall, openChat, openDeployedChat, ChatSetupError, HARNESS_AGENT_NAME, type DeployedTurn } from './harness/chat';
import type { ModelMode } from './harness/core';
import { startDev } from './harness/dev';
import { initProject, InitError } from './init';
import { adoptApp, AdoptAppError } from './adopt';
import { beforeDeploy, runTests } from './harness/tests';
import { deploy, deployments, diff, publish, pull, remove, removePreview, rollback, build, ChecksFailedError, AdoptNotAllowedError, DestructiveNotAllowedError, PurchaseNotAllowedError, WidensAccessError, type EngineOptions } from './engine';
import type { ListingRelease } from './config';

const HELP = `autessa-cdk ${VERSION}: the Autessa CDK

Usage: autessa-cdk <command> [options]

Commands
  build                         Build .autessa/manifest.json and .autessa/files/
  diff        --stage <name>    Preview what a deploy would change (marks WIDENS ACCESS, WILL PURCHASE, ADOPT and DELETES DATA)
  deploy      --stage <name>    Apply the project to the stage's tenant
  rollback    --stage <name>    Roll back to the previous deployment (or --to <id>)
  deployments --stage <name>    List recent deployments
  remove      --stage <name>    Remove the whole project from the stage's tenant: previews every step (tables
                                are deleted with all their rows: DELETES DATA), asks you to type the project's
                                name (or pass --confirm <project>), then removes it and follows it to the end
  pull        --stage <name>    Export a tenant into project files (autessa.yaml)
  publish     --stage <name>    Publish what the stage has deployed to the Marketplace, as the listing in
                                autessa.listing.yaml (created the first time, then a new version each time).
                                Needs the stage's deploy key with the MARKETPLACE_PUBLISH scope
  test                          Run tests/*.test.yaml against a fake Autessa: no account, no network
  test --before-deploy          Build, then check offline for what a deploy would refuse
  dev                           Serve the project's apps locally against a fake Autessa, with sample data
                                (agents run on Autessa's models when AUTESSA_API_KEY is set, else on stubs)
  chat <AgentLogicalId>         Talk to a project's agent here: Autessa answers each turn the way it answers
                                the deployed agent, the project's tools run locally, and each tool call is
                                printed as it runs. With --stage, chat with it in that stage's tenant
  init agent <name>             Write a new agent project into ./<name> (never overwrites a file)
  adopt-app <app> --stage <name>
                                Bring an app built in the web app under a repo: write a project with the app,
                                what it uses, a README and a GitHub deploy workflow, then check it offline.
                                <app> is the app's name or id. Only reads from the tenant; writes files only

Options
  --stage <name>        A stage from autessa.stages.yaml
  --fanout <name>       A fanout group: run against every tenant in it
  --tenant <id>         With --fanout: only this tenant. adopt-app: the tenant id to write in autessa.stages.yaml
  -C, --project <dir>   Project folder (default: current folder)
  --prune               deploy: also delete resources removed from the project
  --to <deploymentId>   rollback: target deployment
  --confirm <project>   remove: the project's name, to remove without being asked (for pipelines)
  --project-name <name> remove: the project to remove (default: the project in this folder)
  --revoke-deploy-keys  remove: also revoke the company's deploy keys made only for this project
  --listing-version <v> publish: the version, e.g. 1.2.0 (default 1.0.0, then the next patch); one the
                        listing already has changes nothing
  --changelog <text>    publish: what changed in this version
  --release <how>       publish: draft (default, private to your company's listing editors), company
                        (shown to your company) or review (submitted; public listings wait for Autessa's review)
  --notes <text>        publish --release review: notes for the reviewers
  --resources <ids>     pull: comma list of logicalIds or kinds (tables, tools, ...); what they depend on comes too
  --include <list>      pull: source,apps (default both)
  --force               pull: overwrite existing files
  --skip-build          Don't run "npm run build" in app folders
  --allow-widen         deploy: apply even when a change widens access (otherwise deploy refuses, exit 3)
  --allow-purchase      deploy: apply even when a change costs money, such as buying a phone number
                        (otherwise deploy refuses, exit 4; the stage also needs allowPhonePurchase: true)
  --adopt               deploy: take over resources already in the tenant under the project's names; the
                        project's version replaces them (otherwise deploy refuses, exit 5)
  --allow-destructive   deploy: delete the columns the project dropped, with their data
                        (otherwise deploy refuses, exit 6)
  --fail-on-widen       diff: exit with code 3 when a change widens access
  --before-deploy       test: run the offline checks instead of the test cases (exit 7 on a problem)
  --only <text>         test: only cases whose name contains this
  --max-tools <n>       test --before-deploy: the company's tool limit (default: the stage's limits.maxTools, then 200)
  --skip-checks         deploy: don't run the offline checks first
  -y, --yes             deploy: apply without asking. deploy never asks, so this is accepted and changes nothing
  --port <n>            dev: the first app's port (default 5400; each further app takes the next)
  --apps <ids>          dev: comma list of app logicalIds (default all)
  --models <mode>       chat, dev: autessa (default) or stub
  --stub                chat, dev: the same as --models stub (replies come from stubs and the dev seed)
  --message <text>      chat: send this one message, print the reply, and exit
  --as-user <email>     chat: the signed-in app user the agent sees (for agents that read it)
  --dir <folder>        init, adopt-app: write the project here instead of ./<name>
  --base-url <url>      API base URL (default env AUTESSA_BASE_URL or https://api.autessa.com)
  --json                Print machine-readable JSON
  --no-color            Plain output
  -h, --help            Show this help
  -v, --version         Show the version

AUTESSA_EXTRA_HEADERS, a JSON object like {"X-Example": "value"}, adds headers to every API request.

Each stage reads its deploy key from its deployKeyEnv; AUTESSA_DEPLOY_KEY only serves a stage without one.
Each fanout tenant needs its own key in its deployKeyEnv (default AUTESSA_DEPLOY_KEY_<TENANT>), so
AUTESSA_DEPLOY_KEY is used for a fanout tenant only when --tenant picks it. The key alone decides which
tenant is changed, so commands refuse a placeholder tenant and a key that is also another tenant's in
autessa.stages.yaml. A company admin creates deploy keys in
Settings > Deploy keys: diff needs "Preview changes", deploy needs "Deploy". chat and dev reach Autessa's
models with AUTESSA_API_KEY (a developer key made by a company admin, or an API key with "Run agents
locally"), else AUTESSA_DEPLOY_KEY when it has "Run agents locally" (dev: the stage's).
chat --stage uses the stage's deploy key (it needs "Chat with agents from your machine"): it sets up the
tenant's local-harness-agent with the agent's settings and talks to it; the agent's tools run in Autessa.

Exit codes
  0  OK
  1  Error: a request failed, or a deployment ended FAILED
  2  Usage: bad flags, arguments or project files
  3  Refused: a change widens access (deploy without --allow-widen, or diff with --fail-on-widen)
  4  Refused: a change costs money (deploy without --allow-purchase)
  5  Refused: a change takes over an existing resource (deploy without --adopt)
  6  Refused: a change deletes data (deploy without --allow-destructive)
  7  Refused: the offline checks found a problem (test --before-deploy, or deploy without --skip-checks)
`;

/** Exit codes shared by the CLIs and the deploy action. When several refusals apply, the lowest wins. */
export const EXIT = { OK: 0, ERROR: 1, USAGE: 2, WIDENS_ACCESS: 3, PURCHASE_NOT_ALLOWED: 4, ADOPT_NOT_ALLOWED: 5, DESTRUCTIVE_NOT_ALLOWED: 6, CHECKS_FAILED: 7 } as const;

export interface ParsedArgs {
  command: string | undefined;
  flags: Record<string, string | boolean>;
  /** Arguments after the command: `chat <Agent>`, `init agent <name>`. */
  args: string[];
}

/** How many arguments each command takes after its name. */
const POSITIONAL: Record<string, number> = { chat: 1, init: 2, 'adopt-app': 1 };

const BOOL = new Set(['revoke-deploy-keys', 'stub', 'before-deploy', 'skip-checks', 'prune', 'force', 'skip-build', 'allow-widen', 'allow-purchase', 'adopt', 'allow-destructive', 'fail-on-widen', 'json', 'no-color', 'help', 'version', 'verbose', 'yes']);
const ALIAS: Record<string, string> = { C: 'project', h: 'help', v: 'version', y: 'yes' };

export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const args: string[] = [];
  let command: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('-')) {
      let name = a.replace(/^--?/, '');
      let value: string | undefined;
      const eq = name.indexOf('=');
      if (eq >= 0) {
        value = name.slice(eq + 1);
        name = name.slice(0, eq);
      }
      name = ALIAS[name] ?? name;
      if (BOOL.has(name)) {
        flags[name] = true;
      } else {
        value = value ?? argv[++i];
        if (value === undefined || value.startsWith('--')) throw new UsageError(`--${name} needs a value.`);
        flags[name] = value;
      }
    } else if (!command) {
      command = a;
    } else if (args.length < (POSITIONAL[command] ?? 0)) {
      args.push(a);
    } else {
      throw new UsageError(`Unexpected argument "${a}".`);
    }
  }
  return { command, flags, args };
}

class UsageError extends Error {}

export interface CliIo {
  out: (s: string) => void;
  err: (s: string) => void;
  isTTY: boolean;
  env: Record<string, string | undefined>;
  cwd: string;
  fetch?: typeof fetch;
  /** Lines typed into `chat`. Without them, chat needs --message. */
  lines?: AsyncIterable<string>;
}

/**
 * Runs the CLI and returns the exit code (see `EXIT`): 0 ok, 1 error, 2 usage, 3 refused because a
 * change widens access (deploy without --allow-widen, or diff --fail-on-widen), 4 refused because a
 * change costs money (deploy without --allow-purchase), 5 refused because a change takes over an
 * existing resource (deploy without --adopt), 6 refused because a change deletes data (deploy
 * without --allow-destructive). When several refusals apply, the lowest wins.
 */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    io.err(`${(e as Error).message}\n\n${HELP}`);
    return 2;
  }
  const { command, flags, args } = parsed;
  if (flags['version']) {
    io.out(VERSION);
    return 0;
  }
  if (flags['help'] || !command || command === 'help') {
    io.out(HELP);
    return command || flags['help'] ? 0 : 2;
  }
  const str = (k: string): string | undefined => (typeof flags[k] === 'string' ? (flags[k] as string) : undefined);
  const json = !!flags['json'];
  const color = io.isTTY && !flags['no-color'] && !io.env['NO_COLOR'];
  const log = (l: string): void => {
    if (!json) io.err(l);
  };
  const opts: EngineOptions = {
    projectDir: str('project') ?? io.cwd,
    env: io.env,
    log,
    ...(str('stage') ? { stage: str('stage')! } : {}),
    ...(str('fanout') ? { fanout: str('fanout')! } : {}),
    ...(str('tenant') ? { tenant: str('tenant')! } : {}),
    ...(str('base-url') ? { baseUrl: str('base-url')! } : {}),
    ...(flags['prune'] ? { prune: true } : {}),
    ...(flags['skip-build'] ? { skipBuild: true } : {}),
    ...(flags['allow-widen'] ? { allowWiden: true } : {}),
    ...(flags['allow-purchase'] ? { allowPurchase: true } : {}),
    ...(flags['adopt'] ? { adopt: true } : {}),
    ...(flags['allow-destructive'] ? { allowDestructive: true } : {}),
    ...(flags['skip-checks'] ? { skipChecks: true } : {}),
    ...(io.fetch ? { fetch: io.fetch } : {}),
  };
  function modelsFlag(): ModelMode | undefined {
    if (flags['stub']) return 'stub';
    const m = str('models');
    if (m === undefined) return undefined;
    if (m !== 'autessa' && m !== 'stub') throw new UsageError(`--models takes autessa or stub, not "${m}".`);
    return m;
  }

  async function chat(agent: string, models: ModelMode): Promise<number> {
    let session;
    try {
      session = await openChat({
        projectDir: opts.projectDir!,
        agent,
        models,
        env: io.env,
        ...(str('as-user') ? { appUser: { email: str('as-user')! } } : {}),
        ...(str('base-url') ? { baseUrl: str('base-url')! } : {}),
        ...(io.fetch ? { fetch: io.fetch } : {}),
      });
    } catch (e) {
      if (!(e instanceof ChatSetupError)) throw e;
      io.err(e.message);
      return EXIT.ERROR;
    }
    if (!json) io.err(models === 'autessa' ? `Chatting with ${agent} on Autessa's models (key from ${session.credentialSource}). Its tools run here.` : `Chatting with ${agent} on stubbed replies. Its tools run here.`);
    const turn = async (message: string): Promise<boolean> => {
      const s = await session.send(message, (r) => {
        if (!json) io.out(formatToolCall(r));
      });
      if (json) io.out(JSON.stringify({ reply: s.reply, blocked: s.blocked, stopReason: s.stopReason, error: s.error, toolCalls: s.toolCalls }));
      if (s.error) {
        // Printed as it is, so every SDK says the same thing.
        if (!json) io.err(s.error);
        return false;
      }
      if (!json) io.out(`${s.blocked ? '[blocked] ' : ''}${s.reply ?? ''}${s.stopReason === 'max_iterations' ? '\n(stopped: the agent reached its maxIterations)' : ''}`);
      return true;
    };
    return converse(turn);
  }

  /** Sends --message, or each line typed, to `turn`. */
  async function converse(turn: (message: string) => Promise<boolean>): Promise<number> {
    const one = str('message');
    if (one !== undefined) return (await turn(one)) ? EXIT.OK : EXIT.ERROR;
    if (!io.lines) {
      io.err('Nothing to read. Pass --message <text>.');
      return EXIT.USAGE;
    }
    if (!json) io.err('Type a message and press Enter. /exit or Ctrl+D ends the chat.');
    for await (const line of io.lines) {
      const text = line.trim();
      if (!text) continue;
      if (text === '/exit' || text === '/quit') break;
      if (!(await turn(text))) return EXIT.ERROR;
    }
    return EXIT.OK;
  }

  /** `chat <Agent> --stage <name>`: the tenant's local-harness-agent answers with the agent's settings; its tools run in Autessa. */
  async function chatDeployed(agent: string, stage: string): Promise<number> {
    let session;
    try {
      session = await openDeployedChat({
        agent,
        stage,
        projectDir: opts.projectDir!,
        env: io.env,
        ...(str('base-url') ? { baseUrl: str('base-url')! } : {}),
        ...(io.fetch ? { fetch: io.fetch } : {}),
      });
    } catch (e) {
      if (!(e instanceof ChatSetupError)) throw e;
      io.err(e.message);
      return EXIT.ERROR;
    }
    if (!json) io.err(`Chatting with ${agent} in ${stage} as ${HARNESS_AGENT_NAME} (key from ${session.credentialSource}). Its tools run in Autessa.`);
    const deployed = session;
    try {
      return await converse(async (message) => {
        const s: DeployedTurn = await deployed.send(message);
        if (!json) s.toolCalls.forEach((r) => io.out(formatToolCall(r)));
        if (json) io.out(JSON.stringify({ reply: s.reply, blocked: s.blocked, error: s.error, toolCalls: s.toolCalls }));
        if (s.error) {
          if (!json) io.err(s.error);
          return false;
        }
        if (!json) io.out(`${s.blocked ? '[blocked] ' : ''}${s.reply ?? ''}`);
        return true;
      });
    } finally {
      await deployed.close();
    }
  }

  try {
    switch (command) {
      case 'build': {
        const r = await build(opts);
        if (json) io.out(JSON.stringify({ outDir: r.outDir, files: r.files.length, warnings: r.warnings, manifest: r.manifest }, null, 2));
        else io.out(`Wrote ${r.outDir} (${r.files.length} file${r.files.length === 1 ? '' : 's'}).`);
        return 0;
      }
      case 'diff': {
        const results = await diff(opts);
        if (json) io.out(JSON.stringify(results.map((r) => ({ stage: r.target.label, tenant: r.target.tenant, summary: r.summary, ...r.preview })), null, 2));
        else io.out(results.map((r) => renderDiff(r.target.label, r.target.tenant, r.preview, { color, verbose: !!flags['verbose'] })).join('\n\n'));
        return flags['fail-on-widen'] && results.some((r) => r.summary.widens > 0) ? 3 : 0;
      }
      case 'test': {
        const shared = {
          projectDir: opts.projectDir!,
          ...(str('stage') ? { stage: str('stage')! } : {}),
        };
        if (flags['before-deploy']) {
          const r = await beforeDeploy({ ...shared, ...(str('max-tools') ? { maxTools: Number(str('max-tools')) } : {}) });
          io.out(json ? JSON.stringify({ errors: r.errors, warnings: r.warnings, counts: r.counts }, null, 2) : r.report);
          return r.errors.length ? EXIT.CHECKS_FAILED : EXIT.OK;
        }
        const run = await runTests({ ...shared, ...(str('only') ? { only: str('only')! } : {}) });
        io.out(json ? JSON.stringify(run.results, null, 2) : run.report);
        return run.passed ? EXIT.OK : EXIT.ERROR;
      }
      case 'deploy': {
        let results;
        try {
          results = await deploy(opts);
        } catch (e) {
          if (e instanceof ChecksFailedError) {
            io.err(e.report);
            return EXIT.CHECKS_FAILED;
          }
          if (!(e instanceof WidensAccessError || e instanceof PurchaseNotAllowedError || e instanceof AdoptNotAllowedError || e instanceof DestructiveNotAllowedError)) throw e;
          const refused = e.code;
          if (json) io.out(JSON.stringify({ refused, previews: e.previews.map((r) => ({ stage: r.target.label, tenant: r.target.tenant, summary: r.summary, ...r.preview })) }, null, 2));
          else io.out(e.previews.map((r) => renderDiff(r.target.label, r.target.tenant, r.preview, { color })).join('\n\n'));
          io.err(e.message);
          if (e instanceof WidensAccessError) return EXIT.WIDENS_ACCESS;
          if (e instanceof PurchaseNotAllowedError) return EXIT.PURCHASE_NOT_ALLOWED;
          return e instanceof AdoptNotAllowedError ? EXIT.ADOPT_NOT_ALLOWED : EXIT.DESTRUCTIVE_NOT_ALLOWED;
        }
        let ok = true;
        for (const r of results) {
          if (!json) io.out(renderDiff(r.target.label, r.target.tenant, r.preview, { color }));
          const st = r.deployment.status;
          if (st !== 'SUCCEEDED') ok = false;
          if (!json) io.out(`\n${r.target.label}: deployment ${r.deployment.deploymentId} ${st}${r.deployment.error ? `: ${r.deployment.error}` : ''}\n`);
          const outcome = json ? [] : renderOutcome(r.deployment, r.preview);
          if (outcome.length) io.out(`${outcome.map((l) => `  ${l}`).join('\n')}\n`);
          if (!json && r.agentsToRepublish.length) {
            io.out(`${r.target.label}: a published agent keeps the copy of its tools it was published with. Publish these agents again in Autessa so they run the tools this deploy changed: ${r.agentsToRepublish.join(', ')}\n`);
          }
        }
        if (json) io.out(JSON.stringify(results.map((r) => ({ stage: r.target.label, tenant: r.target.tenant, summary: r.summary, deployment: r.deployment, agentsToRepublish: r.agentsToRepublish })), null, 2));
        return ok ? 0 : 1;
      }
      case 'rollback': {
        const results = await rollback({ ...opts, ...(str('to') ? { to: str('to')! } : {}) });
        if (json) io.out(JSON.stringify(results.map((r) => ({ stage: r.target.label, deployment: r.deployment })), null, 2));
        else for (const r of results) io.out(`${r.target.label}: rollback ${r.deployment.deploymentId} ${r.deployment.status}`);
        return results.every((r) => r.deployment.status === 'SUCCEEDED' || r.deployment.status === 'ROLLED_BACK') ? 0 : 1;
      }
      case 'publish': {
        const release = str('release');
        const { target, result } = await publish({
          ...opts,
          ...(str('listing-version') ? { version: str('listing-version')! } : {}),
          ...(str('changelog') ? { changelog: str('changelog')! } : {}),
          ...(release ? { release: release as ListingRelease } : {}),
          ...(str('notes') ? { notes: str('notes')! } : {}),
        });
        if (json) io.out(JSON.stringify({ stage: target.label, ...result }, null, 2));
        else {
          const what = result.unchanged ? 'already has' : result.created ? 'created with' : 'published';
          io.out(`${target.label} -> ${result.slug} ${what} version ${result.version}${result.reviewStatus ? ` (${result.reviewStatus})` : ''}`);
          for (const w of result.warnings ?? []) io.err(`warning: ${w}`);
        }
        return 0;
      }
      case 'deployments': {
        const results = await deployments(opts);
        if (json) {
          io.out(JSON.stringify(results.map((r) => ({ stage: r.target.label, deployments: r.deployments })), null, 2));
        } else {
          for (const r of results) {
            io.out(`Stage ${r.target.label} (tenant ${r.target.tenant})`);
            if (!r.deployments.length) io.out('  No deployments yet.');
            for (const d of r.deployments) {
              io.out(`  ${(d.deploymentId ?? "").padEnd(24)} ${(d.status ?? "").padEnd(11)} ${d.startedAt ?? ''}${d.finishedAt ? ` -> ${d.finishedAt}` : ''}${d.error ? `  ${d.error}` : ''}`);
            }
          }
        }
        return 0;
      }
      case 'remove': {
        const removeOpts = {
          ...opts,
          ...(str('project-name') ? { project: str('project-name')! } : {}),
          ...(flags['revoke-deploy-keys'] ? { revokeDeployKeys: true } : {}),
        };
        const previews = await removePreview(removeOpts);
        if (!json) io.out(previews.map((p) => renderRemoval(p.target.label, p.target.tenant, p.preview, { color })).join('\n\n'));
        const asJson = (extra: object = {}): void => {
          if (json) io.out(JSON.stringify({ previews: previews.map((p) => ({ stage: p.target.label, tenant: p.target.tenant, project: p.project, ...p.preview })), ...extra }, null, 2));
        };
        if (previews.every((p) => p.preview.nothingToRemove)) {
          asJson();
          if (!json) io.out('\nNothing to remove.');
          return EXIT.OK;
        }
        const project = previews[0]!.project;
        let confirm = str('confirm');
        if (confirm === undefined && io.isTTY && io.lines && !json) {
          io.err(`\nType the project's name (${project}) to remove it, or press Enter to stop:`);
          const first = await io.lines[Symbol.asyncIterator]().next();
          confirm = first.done ? '' : String(first.value).trim();
        }
        if (!confirm || previews.some((p) => p.project !== confirm!.trim())) {
          asJson({ removed: false });
          io.err(confirm ? `Not removed: "${confirm}" isn't the project's name (${project}).` : `Not removed. To remove it, type the project's name, or pass --confirm ${project}.`);
          return EXIT.USAGE;
        }
        const results = await remove({ ...removeOpts, confirm }, previews);
        const ok = results.length === previews.length && results.every((r) => !r.deployment || r.deployment.status === 'SUCCEEDED');
        asJson({ removed: ok, removals: results.map((r) => ({ stage: r.target.label, tenant: r.target.tenant, deployment: r.deployment ?? null })) });
        if (!json) {
          for (const r of results) {
            io.out(r.deployment ? `\n${r.target.label}: removal ${r.deployment.deploymentId} ${r.deployment.status}${r.deployment.error ? `: ${r.deployment.error}` : ''}` : `\n${r.target.label}: nothing to remove`);
          }
        }
        return ok ? EXIT.OK : EXIT.ERROR;
      }
      case 'dev': {
        const server = await startDev({
          projectDir: opts.projectDir!,
          log: (l) => io.out(l),
          ...(str('stage') ? { stage: str('stage')! } : {}),
          ...(str('port') ? { port: Number(str('port')) } : {}),
          ...(str('apps') ? { apps: str('apps')!.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
          ...(flags['skip-build'] ? { skipBuild: true } : {}),
          ...(modelsFlag() ? { models: modelsFlag()! } : {}),
          env: io.env,
        });
        io.out(`Serving ${server.apps.length} app${server.apps.length === 1 ? '' : 's'} on a fake Autessa. Press Ctrl+C to stop.`);
        await new Promise<void>(() => undefined);
        return 0;
      }
      case 'chat': {
        const agent = args[0];
        if (!agent) {
          io.err('Usage: autessa-cdk chat <AgentLogicalId> [--stub] [--as-user <email>] [--message <text>] | --stage <name> [--message <text>]');
          return EXIT.USAGE;
        }
        if (str('stage')) return await chatDeployed(agent, str('stage')!);
        return await chat(agent, modelsFlag() ?? 'autessa');
      }
      case 'init': {
        const [template, name] = args;
        if (!template || !name) {
          io.err('Usage: autessa-cdk init agent <name>');
          return EXIT.USAGE;
        }
        try {
          const r = initProject(template, name, { parentDir: opts.projectDir!, ...(str('dir') ? { dir: resolve(opts.projectDir!, str('dir')!) } : {}) });
          if (json) io.out(JSON.stringify(r, null, 2));
          else {
            io.out(`Wrote ${r.files.length} files to ${r.dir}. Next:`);
            io.out(`  cd ${r.dir}`);
            io.out('  npx autessa-cdk test');
            io.out(`  npx autessa-cdk chat ${r.agent}`);
            io.out('  npx autessa-cdk diff --stage dev');
            io.out('  npx autessa-cdk deploy --stage dev');
          }
          return EXIT.OK;
        } catch (e) {
          if (!(e instanceof InitError)) throw e;
          io.err(e.message);
          return EXIT.USAGE;
        }
      }
      case 'adopt-app': {
        const app = args[0];
        const stage = str('stage');
        if (!app || !stage || str('fanout')) {
          io.err('Usage: autessa-cdk adopt-app <app name or id> --stage <name> [--dir <folder>] [--tenant <id>] [--json]');
          return EXIT.USAGE;
        }
        let r;
        try {
          r = await adoptApp(app, {
            ...opts,
            stage,
            ...(str('dir') ? { dir: str('dir')! } : {}),
            ...(str('tenant') ? { tenant: str('tenant')! } : {}),
          });
        } catch (e) {
          if (!(e instanceof AdoptAppError)) throw e;
          io.err(e.message);
          return EXIT.USAGE;
        }
        if (json) {
          io.out(JSON.stringify({
            app: r.app,
            stage: r.stage,
            tenant: r.tenant,
            deployKeyEnv: r.deployKeyEnv,
            dir: r.dir,
            resources: r.resources,
            files: r.files,
            warnings: r.warnings,
            checks: { errors: r.checks.errors, warnings: r.checks.warnings },
            nextSteps: r.nextSteps,
          }, null, 2));
        } else {
          const counts = Object.entries(r.resources).filter(([k]) => k !== 'apps').map(([k, ids]) => `${ids.length} ${k}`);
          io.out(`Wrote ${r.files.length} files to ${r.dir}: the app "${r.app.name}"${r.app.id ? ` (id ${r.app.id})` : ''}${counts.length ? ` and ${counts.join(', ')}` : ''}.`);
          for (const w of r.warnings) io.out(`  Note: ${w}`);
          io.out(r.checks.errors.length || r.checks.warnings.length ? `\nOffline checks:\n${r.checks.report}` : '\nOffline checks passed.');
          io.out('\nNext steps:');
          r.nextSteps.forEach((step, i) => io.out(`  ${i + 1}. ${step}`));
        }
        return r.checks.errors.length ? EXIT.CHECKS_FAILED : EXIT.OK;
      }
      case 'pull': {
        const r = await pull({
          ...opts,
          ...(str('resources') ? { resources: str('resources')!.split(',').map((s) => s.trim()).filter(Boolean) } : {}),
          ...(str('include') ? { include: str('include')!.split(',').map((s) => s.trim()) as Array<'source' | 'apps'> } : {}),
          ...(flags['force'] ? { force: true } : {}),
        });
        if (json) io.out(JSON.stringify(r, null, 2));
        else io.out(`Wrote ${r.configPath} and ${r.written.length} file${r.written.length === 1 ? '' : 's'}.`);
        return 0;
      }
      default:
        io.err(`Unknown command "${command}".\n\n${HELP}`);
        return 2;
    }
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(e.message);
      return EXIT.USAGE;
    }
    if (e instanceof AutessaError) {
      io.err(`Error: ${e.message}${e.hint ? `\nHint: ${e.hint}` : ''}${e.requestId ? `\nRequest id: ${e.requestId}` : ''}`);
    } else {
      io.err(`Error: ${(e as Error)?.message ?? String(e)}`);
    }
    return 1;
  }
}

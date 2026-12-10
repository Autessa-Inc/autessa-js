/**
 * `adopt-app <name|id> --stage <name>`: brings one app built in the Autessa web app under a repo. It exports the app
 * and what it uses into a new project folder, with a GitHub workflow that previews on pull requests and deploys on
 * push to main. It only reads from the tenant and writes files: nothing in the tenant changes, and no repo is created.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { stringify as toYaml } from 'yaml';
import { AutessaError, type DeployExportResponse } from '@autessa/core';
import { loadStages, type StageDef, type Target } from './config';
import { deployClient, downloadExportFiles, exportDestination, exportedProjectDoc, type EngineOptions } from './engine';
import { beforeDeploy } from './harness/tests';
import type { Finding } from './harness/core/checks';

/** The deploy action the written workflow uses, pinned by commit like the projects that use it. */
export const DEPLOY_ACTION = 'Autessa-Inc/autessa-deploy-action@804d0c4db2f6e07a4d25cf481ad22605f3e27c95';
const CHECKOUT_ACTION = 'actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2';

/** Written to autessa.stages.yaml when the stage isn't in one already and no --tenant is given. */
export const TENANT_PLACEHOLDER = 'your-tenant-id';

export interface AdoptAppOptions extends Omit<EngineOptions, 'fanout' | 'stage' | 'tenant'> {
  /** The stage whose tenant has the app. Read from autessa.stages.yaml in `projectDir` when it is there. */
  stage: string;
  /** The folder to write the project into. Default `<projectDir>/<the app's name as a folder name>`. */
  dir?: string;
  /** The tenant id to write in autessa.stages.yaml when the stage isn't in one already. */
  tenant?: string;
}

export interface AdoptedApp {
  logicalId: string;
  name: string;
  /** The id the tenant knows the app by. */
  id?: string;
}

export interface AdoptAppResult {
  dir: string;
  stage: string;
  tenant: string;
  deployKeyEnv: string;
  app: AdoptedApp;
  /** What the project manages, by kind (`apps`, `tables`, `tools`, ...), as logicalIds. */
  resources: Record<string, string[]>;
  /** Every file written, relative to `dir`. */
  files: string[];
  /** What the export left out or changed, as the server said it. */
  warnings: string[];
  /** The offline checks on the written project (`test --before-deploy`). */
  checks: { errors: Finding[]; warnings: Finding[]; report: string };
  nextSteps: string[];
}

/** A usage problem: no such app, several apps with that name, files in the way. */
export class AdoptAppError extends Error {}

/** The export as this command reads it: `tenantIds` (logicalId to the tenant's id) and `warnings` are newer than the generated type. */
type ExportWithIds = DeployExportResponse & { tenantIds?: Record<string, string>; warnings?: string[] };
type ExportedApp = { logicalId?: string; name?: string };

/** `My Portal!` becomes `my-portal`. */
export function folderNameFor(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return /^[a-z]/.test(slug) ? slug : `app-${slug || 'adopted'}`;
}

/** The stage's deploy key variable when the stage isn't in a stages file: `AUTESSA_DEPLOY_KEY_<STAGE>`. */
export function deployKeyEnvFor(stage: string): string {
  return `AUTESSA_DEPLOY_KEY_${stage.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')}`;
}

function describeApp(a: ExportedApp, ids: Record<string, string>): string {
  const id = a.logicalId ? ids[a.logicalId] : undefined;
  return `"${a.name ?? a.logicalId}"${id ? ` (id ${id})` : ''}`;
}

/**
 * The one app `query` names: by the tenant's id for it, by logicalId, else by exact name. Throws AdoptAppError,
 * listing the candidates, when none or several match.
 */
export function findApp(query: string, apps: ExportedApp[], ids: Record<string, string>): AdoptedApp {
  const pick = (a: ExportedApp): AdoptedApp => ({
    logicalId: a.logicalId!,
    name: a.name ?? a.logicalId!,
    ...(ids[a.logicalId!] ? { id: ids[a.logicalId!] } : {}),
  });
  const listed = apps.filter((a) => a.logicalId);
  const byId = listed.filter((a) => ids[a.logicalId!] === query || a.logicalId === query);
  if (byId.length === 1) return pick(byId[0]!);
  const byName = listed.filter((a) => a.name === query);
  if (byName.length === 1) return pick(byName[0]!);
  if (byName.length > 1) {
    throw new AdoptAppError(`${byName.length} apps are named "${query}": ${byName.map((a) => describeApp(a, ids)).join(', ')}. Name the one you mean by its id.`);
  }
  if (!listed.length) throw new AdoptAppError(`No app named "${query}": this tenant has no apps your deploy key can read.`);
  const shown = listed.slice(0, 50).map((a) => `  ${describeApp(a, ids)}`);
  const more = listed.length > shown.length ? `\n  ... and ${listed.length - shown.length} more` : '';
  throw new AdoptAppError(`No app named "${query}" (or with that id) in this tenant. Its apps:\n${shown.join('\n')}${more}`);
}

/** The stage to adopt from: the one in autessa.stages.yaml in `from`, else a new one with its key in AUTESSA_DEPLOY_KEY_<STAGE>. */
function stageFor(from: string, name: string, tenant: string | undefined): { def: StageDef; deployKeyEnv: string } {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) {
    throw new AdoptAppError(`"${name}" can't name a stage. Use letters, digits, ".", "-" or "_".`);
  }
  const known = loadStages(from).stages.find((s) => s.name === name);
  if (known) {
    const deployKeyEnv = known.deployKeyEnv ?? deployKeyEnvFor(name);
    return { def: { ...known, deployKeyEnv }, deployKeyEnv };
  }
  const deployKeyEnv = deployKeyEnvFor(name);
  return { def: { name, tenant: tenant ?? TENANT_PLACEHOLDER, deployKeyEnv }, deployKeyEnv };
}

function targetOf(def: StageDef, deployKeyEnv: string): Target {
  return {
    stage: def.name,
    label: def.name,
    tenant: def.tenant,
    deployKeyEnv,
    variables: { ...(def.variables ?? {}) },
    drift: def.permissions?.drift,
    ...(typeof def.allowPhonePurchase === 'boolean' ? { allowPhonePurchase: def.allowPhonePurchase } : {}),
    ...(def.limits?.maxTools ? { maxTools: def.limits.maxTools } : {}),
  };
}

/** What the project manages, by kind, from the exported manifest. */
export function resourcesByKind(manifest: Record<string, unknown>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const apps = (manifest['apps'] as ExportedApp[] | undefined) ?? [];
  if (apps.length) out['apps'] = apps.map((a) => a.logicalId!).filter(Boolean);
  const resources = (manifest['resources'] as Record<string, unknown> | undefined) ?? {};
  for (const [kind, list] of Object.entries(resources)) {
    if (!Array.isArray(list)) continue;
    const ids = list.map((r) => (r as { logicalId?: string })?.logicalId).filter((x): x is string => !!x);
    if (ids.length) out[kind] = ids;
  }
  return out;
}

/** The pull request key's repository secret: `AUTESSA_PREVIEW_KEY_<STAGE>`, a deploy key with only "Preview changes". */
export function previewKeySecretFor(stage: string): string {
  return deployKeyEnvFor(stage).replace(/^AUTESSA_DEPLOY_KEY_/, 'AUTESSA_PREVIEW_KEY_');
}

/** The GitHub environment that holds the stage's deploy key: `production` for `prod`, else the stage's name. */
export function environmentFor(stage: string): string {
  return stage === 'prod' ? 'production' : stage;
}

/**
 * The GitHub workflow, with split keys like autessa-deploy-action's example: pull requests preview with a
 * "Preview changes" key from a repository secret; pushes to main (or a run by hand, where the first deploy can adopt)
 * deploy with the stage's deploy key, an environment secret only that job can read, one deploy per stage at a time.
 * Each job skips with a notice until its key is set, so pushing before setup deploys nothing.
 */
export function workflowFor(stage: string, deployKeyEnv: string): string {
  const previewSecret = previewKeySecretFor(stage);
  const environment = environmentFor(stage);
  const keyCheck = (secret: string, where: string) => `      - id: key
        name: Check the key is set
        env:
          KEY: \${{ secrets.${secret} }}
        run: |
          if [ -n "$KEY" ]; then
            echo "configured=true" >> "$GITHUB_OUTPUT"
          else
            echo "::notice title=Autessa skipped::Add ${where} to turn this on. Nothing was changed."
            echo "configured=false" >> "$GITHUB_OUTPUT"
          fi`;
  return `# Deploys this project to Autessa: a preview on every pull request, a deploy on every push to main.
# It deploys to the ${stage} stage in autessa.stages.yaml, which reads its key from ${deployKeyEnv}.
#
# Keys (a company admin creates them in Autessa under Settings -> Deploy keys):
#   Repository secret ${previewSecret}: "Preview changes" only, for pull requests.
#   Environment secret ${deployKeyEnv} in the GitHub environment "${environment}": "Preview changes" and "Deploy".
# Why split: pull request jobs run branch code, so they only get a key that can look, not change. Environment
# secrets reach only jobs that name the environment, and the deploy job runs only on main.
# Until a key is set, its job is skipped with a notice, so pushing before setup deploys nothing.
# The first deploy takes over the app and what it uses: run this workflow by hand with "adopt" checked, or run
# npx autessa-cdk deploy --stage ${stage} --adopt from a terminal. Later deploys don't need it.
name: Autessa deploy

on:
  pull_request:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      adopt:
        description: Take over the resources already in the tenant under the project's names (the first deploy)
        type: boolean
        default: false
      allow_widen:
        description: Apply even when a change gives someone more access (review the preview first)
        type: boolean
        default: false

permissions:
  contents: read

jobs:
  preview:
    name: Preview changes
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    concurrency:
      group: autessa-preview-\${{ github.ref }}
      cancel-in-progress: true
    env:
      ${deployKeyEnv}: \${{ secrets.${previewSecret} }}
    steps:
${keyCheck(previewSecret, `the repository secret ${previewSecret}`)}
      - if: steps.key.outputs.configured == 'true'
        uses: ${CHECKOUT_ACTION}
      - if: steps.key.outputs.configured == 'true'
        uses: ${DEPLOY_ACTION}
        with:
          command: diff
          stages: ${stage}

  deploy:
    name: Deploy
    if: github.ref == 'refs/heads/main' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')
    runs-on: ubuntu-latest
    environment: ${environment}
    concurrency:
      group: autessa-deploy-${stage}
      cancel-in-progress: false
    env:
      ${deployKeyEnv}: \${{ secrets.${deployKeyEnv} }}
    steps:
${keyCheck(deployKeyEnv, `the environment secret ${deployKeyEnv} in the GitHub environment ${environment}`)}
      - if: steps.key.outputs.configured == 'true'
        uses: ${CHECKOUT_ACTION}
      - if: steps.key.outputs.configured == 'true'
        uses: ${DEPLOY_ACTION}
        with:
          command: deploy
          stages: ${stage}
          adopt: \${{ inputs.adopt == true }}
          allow-widen: \${{ inputs.allow_widen == true }}
`;
}

/** The things to know before the first deploy; in the README and the printed next steps. */
export const FIRST_DEPLOY_NOTES = [
  "The first deploy publishes the app's draft: edits made in the web app and not yet published go live.",
  'Binary files (images, fonts, PDFs) may not survive the export. Check the app folder against the app and add any that are missing before the first deploy: a deploy removes app files the project does not have.',
  "Who may visit the app (its visitor grants) is left as it is: this project doesn't set it, and deploys don't change it.",
];

export function nextStepsFor(stage: string, deployKeyEnv: string, tenantPlaceholder: boolean): string[] {
  return [
    'Create a GitHub repository and push this folder to its main branch.',
    `Add the repository secret ${previewKeySecretFor(stage)}: a deploy key for this tenant with only "Preview changes", for pull requests (a company admin creates deploy keys in Settings → Deploy keys).`,
    `Create the GitHub environment ${environmentFor(stage)} (Settings → Environments; limit it to the main branch) and add the environment secret ${deployKeyEnv}: a deploy key with "Preview changes" and "Deploy", for merges.`,
    ...(tenantPlaceholder ? [`Put the tenant's id in autessa.stages.yaml in place of ${TENANT_PLACEHOLDER}.`] : []),
    `Preview the first deploy: ${deployKeyEnv}=<key> npx autessa-cdk diff --stage ${stage}. Every resource should be marked ADOPT (or unchanged); a CREATE for one of them would make a duplicate, so stop and find out why.`,
    `Run the first deploy with --adopt: npx autessa-cdk deploy --stage ${stage} --adopt (or run the workflow by hand with "adopt" checked). It takes over the existing app and resources instead of creating copies. Later deploys, including the ones the workflow runs on push to main, don't need --adopt.`,
    ...FIRST_DEPLOY_NOTES,
  ];
}

function readmeFor(r: { app: AdoptedApp; stage: string; tenant: string; deployKeyEnv: string; resources: Record<string, string[]>; warnings: string[] }, tenantPlaceholder: boolean): string {
  const { app, stage, deployKeyEnv } = r;
  const kinds = Object.entries(r.resources)
    .map(([kind, ids]) => `- ${kind}: ${ids.map((id) => `\`${id}\``).join(', ')}`)
    .join('\n');
  const warnings = r.warnings.length ? `\n\nThe export said:\n\n${r.warnings.map((w) => `- ${w}`).join('\n')}` : '';
  return `# ${app.name}

This repository manages the Autessa app "${app.name}" and everything it uses, in the \`${stage}\` stage. It was
written by \`autessa-cdk adopt-app\` from the app as it was in Autessa.

## What is here

- \`autessa.yaml\`: the app and the resources it uses.
- \`apps/${app.logicalId}/\`: the app's files. \`autessa.config.json\` names what the app uses as \`{{ref:...}}\`,
  which each deploy fills in with the tenant's own ids.
- \`tools/\`: tool sources, where the app uses tools.
- \`autessa.stages.yaml\`: where it deploys. Stage \`${stage}\` (tenant \`${r.tenant}\`), with its deploy key in \`${deployKeyEnv}\`.
- \`.github/workflows/deploy.yml\`: a preview on every pull request, a deploy on every push to main.

What the project manages:

${kinds}${warnings}

## How this repository manages the app

- Change the app here, not in the Autessa web app. Open a pull request: the workflow posts a preview of what the
  merge will change.
- Merging to main deploys it to \`${stage}\`. The deploy changes only what this project names.
- **Edits made in the web app are overwritten by the next deploy.** To keep a change someone made there, bring it
  into the repository first: \`npx autessa-cdk pull --stage ${stage} --resources ${app.logicalId} --force\`, then
  review the changes and commit them.

## Set it up (once)

1. Create a GitHub repository and push this folder to its main branch.
2. Add the repository secret \`${previewKeySecretFor(stage)}\` with a deploy key for the tenant that has only "Preview changes".
   Pull requests run branch code, so they only get a key that can look. A company admin creates deploy keys in
   Settings → Deploy keys.
3. Create the GitHub environment \`${environmentFor(stage)}\` (Settings → Environments; limit it to the main branch, and add
   required reviewers if you want them) and add the environment secret \`${deployKeyEnv}\` with a deploy key that has
   "Preview changes" and "Deploy". Only the deploy job, on main, can read it. Until a key is set, its job is skipped and
   nothing changes.${tenantPlaceholder ? `\n4. Put the tenant's id in \`autessa.stages.yaml\` in place of \`${TENANT_PLACEHOLDER}\`.` : ''}

## The first deploy takes over the app

The app and the resources it uses already exist in the tenant. The first deploy takes them over by name (marked
ADOPT in the preview) instead of creating copies. Preview it first:

\`\`\`bash
export ${deployKeyEnv}="<deploy key>"
npx autessa-cdk diff --stage ${stage}
\`\`\`

Every resource should be marked ADOPT, or show no change. A CREATE for one of them means it would be made again as
a duplicate: stop and find out why (it may have been renamed in the web app). When two resources of a kind have
the same name, the preview refuses until the extra one is renamed.

Then deploy with \`--adopt\`, or run the workflow by hand (Actions, "Autessa deploy", "Run workflow") with "adopt" checked:

\`\`\`bash
npx autessa-cdk deploy --stage ${stage} --adopt
\`\`\`

Later deploys, including the ones the workflow runs on push to main, don't need \`--adopt\`.

Before the first deploy, know that:

${FIRST_DEPLOY_NOTES.map((n) => `- ${n}`).join('\n')}

## Check it on your machine

\`\`\`bash
npx autessa-cdk test --before-deploy
\`\`\`

This builds the project and runs the checks a deploy runs first. Nothing leaves your machine.
`;
}

/**
 * Exports one app and what it uses into a new project folder, then checks it offline. Only reads from the tenant.
 * Refuses, writing nothing, when any file it would write is already there.
 */
export async function adoptApp(appQuery: string, opts: AdoptAppOptions): Promise<AdoptAppResult> {
  const from = resolve(opts.projectDir ?? '.');
  const { def, deployKeyEnv } = stageFor(from, opts.stage, opts.tenant);
  const target = targetOf(def, deployKeyEnv);
  const client = deployClient(target, opts);

  // Which app: the apps (with what they use) and the tenant's id for each.
  const listing = await client.get<ExportWithIds>('/clients/deploy/export', { resources: 'apps', include: 'apps', stage: target.stage });
  if (!listing.manifest) throw new AutessaError({ status: 0, code: 'invalid_response', message: 'The export had no manifest.' });
  if (!listing.tenantIds) {
    throw new AutessaError({
      status: 0,
      code: 'unsupported',
      message: "This Autessa can't adopt an app yet: its export doesn't say which tenant id each resource is. Nothing was written.",
    });
  }
  const app = findApp(appQuery, ((listing.manifest as Record<string, unknown>)['apps'] as ExportedApp[] | undefined) ?? [], listing.tenantIds);

  // The app and what it uses. The server follows the app's registry, sign-in tables and hosting permissions, then what
  // those depend on. logicalIds are kept exactly as exported, so the first deploy matches the existing resources.
  const res = await client.get<ExportWithIds>('/clients/deploy/export', { resources: app.logicalId, include: 'source,apps', stage: target.stage });
  const manifest = res.manifest as Record<string, unknown> | undefined;
  if (!manifest) throw new AutessaError({ status: 0, code: 'invalid_response', message: 'The export had no manifest.' });
  if (!((manifest['apps'] as ExportedApp[] | undefined) ?? []).some((a) => a.logicalId === app.logicalId)) {
    throw new AutessaError({ status: 0, code: 'invalid_response', message: `The export did not include the app ${app.logicalId}.` });
  }

  const dir = opts.dir ? resolve(from, opts.dir) : join(from, folderNameFor(app.name));
  const exportFiles = res.files ?? [];
  const resources = resourcesByKind(manifest);
  const warnings = [...(res.warnings ?? [])];
  const tenantPlaceholder = def.tenant === TENANT_PLACEHOLDER;
  const projectName = folderNameFor(app.name);
  const doc = exportedProjectDoc(
    manifest,
    exportFiles.map((f) => f.path ?? '').filter(Boolean),
    projectName,
  );
  const stagesDoc = { stages: [def] };
  const generated: Record<string, string> = {
    'autessa.yaml': `# The Autessa app "${app.name}" and what it uses, adopted from stage ${def.name}.\n${toYaml({ ...doc, name: projectName })}`,
    'autessa.stages.yaml': `# Where this project deploys. The deploy key comes from ${deployKeyEnv} (in GitHub, the workflow sets it from a secret).\n${toYaml(stagesDoc)}`,
    '.gitignore': '.autessa/\nnode_modules/\ndist/\n.env*\n',
    'package.json': `${JSON.stringify(
      {
        name: projectName,
        private: true,
        type: 'module',
        scripts: {
          check: 'autessa-cdk test --before-deploy',
          diff: `autessa-cdk diff --stage ${def.name}`,
          deploy: `autessa-cdk deploy --stage ${def.name}`,
        },
        devDependencies: { '@autessa/cdk': '^0.1.0' },
      },
      null,
      2,
    )}\n`,
    'README.md': readmeFor({ app, stage: def.name, tenant: def.tenant, deployKeyEnv, resources, warnings }, tenantPlaceholder),
    '.github/workflows/deploy.yml': workflowFor(def.name, deployKeyEnv),
  };

  // Nothing is written when anything is in the way.
  const paths = [...Object.keys(generated), ...exportFiles.map((f) => f.path).filter((p): p is string => !!p)];
  const there = paths.filter((p) => existsSync(exportDestination(dir, p)));
  if (there.length) {
    throw new AdoptAppError(`Not overwriting what is already in ${dir}: ${there.join(', ')}. Choose another folder with --dir.`);
  }
  const downloaded = await downloadExportFiles(exportFiles, dir, {
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.log ? { log: opts.log } : {}),
  });
  for (const [rel, text] of Object.entries(generated)) {
    const file = join(dir, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text, { flag: 'wx' });
  }

  let checks: AdoptAppResult['checks'];
  try {
    const r = await beforeDeploy({
      projectDir: dir,
      context: { stage: target.stage, tenant: target.tenant, variables: target.variables },
      ...(target.maxTools ? { maxTools: target.maxTools } : {}),
    });
    checks = { errors: r.errors, warnings: r.warnings, report: r.report };
  } catch (e) {
    const message = (e as Error)?.message ?? String(e);
    checks = { errors: [{ code: 'build_failed', message }], warnings: [], report: `The project did not build: ${message}` };
  }

  return {
    dir,
    stage: def.name,
    tenant: def.tenant,
    deployKeyEnv,
    app,
    resources,
    files: [...downloaded, ...Object.keys(generated)],
    warnings,
    checks,
    nextSteps: nextStepsFor(def.name, deployKeyEnv, tenantPlaceholder),
  };
}

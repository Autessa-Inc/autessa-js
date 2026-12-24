import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { adoptApp, AdoptAppError, DEPLOY_ACTION, deployKeyEnvFor, environmentFor, findApp, folderNameFor, previewKeySecretFor, runCli, TENANT_PLACEHOLDER, workflowFor } from '../src/internal';
import { mockFetch, type RecordedCall } from '../../core/test/mockFetch';

const sha = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;

function tmpDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'autessa-adopt-'));
  for (const [p, content] of Object.entries(files)) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), content);
  }
  return dir;
}

const TOOL_SOURCE = 'response.setResponse(JSON.stringify({ ok: true }));\n';
const INDEX_HTML = '<!doctype html><title>Customer Portal</title>';
const CONFIG_JSON = '{\n  "tables": { "CUSTOMERS": "{{ref:table_customers}}" },\n  "tools": { "LOOKUP": "{{ref:tool_lookup}}" }\n}\n';

const APPS = [
  { logicalId: 'app_customer_portal', name: 'Customer Portal', files: [] },
  { logicalId: 'app_staff', name: 'Staff', files: [] },
  { logicalId: 'app_staff_2', name: 'Staff', files: [] },
];
const IDS = { app_customer_portal: 'apSq1', app_staff: 'apSq2', app_staff_2: 'apSq3' };

/** The app and what it uses, as the export returns it for resources=app_customer_portal. */
const CLOSURE = {
  schemaVersion: 2,
  metadata: { name: 'export' },
  resources: {
    tables: [{ logicalId: 'table_customers', schema: { tableName: 'customers', columnDefinitions: [{ columnName: 'name', columnType: 'SHORT_TEXT' }] } }],
    tools: [{ logicalId: 'tool_lookup', tool: { name: 'Lookup', description: 'Find a customer' }, source: { path: 'tools/tool_lookup.as', hash: sha(TOOL_SOURCE) } }],
  },
  apps: [
    {
      logicalId: 'app_customer_portal',
      name: 'Customer Portal',
      files: [
        { path: 'index.html', hash: sha(INDEX_HTML) },
        { path: 'autessa.config.json', hash: sha(CONFIG_JSON) },
      ],
    },
  ],
  files: [],
};

const DOWNLOADS: Record<string, string> = {
  '/tool': TOOL_SOURCE,
  '/index': INDEX_HTML,
  '/config': CONFIG_JSON,
};

function exportServer(opts: { tenantIds?: boolean } = {}) {
  return mockFetch((call: RecordedCall) => {
    if (call.url.host === 'files.example.test') return { text: DOWNLOADS[call.url.pathname] ?? '' };
    if (call.url.pathname !== '/clients/deploy/export') return { status: 404, json: { errors: [`unexpected ${call.url.pathname}`] } };
    const resources = call.url.searchParams.get('resources');
    const ids = opts.tenantIds === false ? {} : { tenantIds: { ...IDS, table_customers: 'tbSq1', tool_lookup: 'tlSq1' } };
    if (resources === 'apps') return { json: { manifest: { schemaVersion: 2, apps: APPS }, files: [], warnings: [], ...ids } };
    return {
      json: {
        manifest: CLOSURE,
        files: [
          { path: 'tools/tool_lookup.as', hash: sha(TOOL_SOURCE), url: 'https://files.example.test/tool' },
          { path: 'apps/app_customer_portal/index.html', hash: sha(INDEX_HTML), url: 'https://files.example.test/index' },
          { path: 'apps/app_customer_portal/autessa.config.json', hash: sha(CONFIG_JSON), url: 'https://files.example.test/config' },
        ],
        warnings: ['Left out: tool Draft helper (a draft)'],
        ...ids,
      },
    };
  });
}

const ENV = { AUTESSA_DEPLOY_KEY_DEV: 'dk_dev' };

describe('adopt-app: finding the app', () => {
  it('finds the app by the id the tenant knows it by, by logicalId, and by exact name', () => {
    expect(findApp('apSq2', APPS, IDS)).toEqual({ logicalId: 'app_staff', name: 'Staff', id: 'apSq2' });
    expect(findApp('app_staff_2', APPS, IDS)).toEqual({ logicalId: 'app_staff_2', name: 'Staff', id: 'apSq3' });
    expect(findApp('Customer Portal', APPS, IDS)).toEqual({ logicalId: 'app_customer_portal', name: 'Customer Portal', id: 'apSq1' });
  });

  it('refuses a name two apps share, listing them with their ids', () => {
    expect(() => findApp('Staff', APPS, IDS)).toThrow(AdoptAppError);
    expect(() => findApp('Staff', APPS, IDS)).toThrow('2 apps are named "Staff": "Staff" (id apSq2), "Staff" (id apSq3). Name the one you mean by its id.');
  });

  it('refuses an app that is not there, listing the apps that are', () => {
    expect(() => findApp('customer portal', APPS, IDS)).toThrow(/No app named "customer portal" \(or with that id\) in this tenant. Its apps:\n {2}"Customer Portal" \(id apSq1\)/);
    expect(() => findApp('x', [], {})).toThrow('No app named "x": this tenant has no apps your deploy key can read.');
  });
});

describe('adopt-app: writing the project', () => {
  it('asks the export for the apps, then for the one app, and only reads from the tenant', async () => {
    const from = tmpDir();
    const mock = exportServer();
    await adoptApp('Customer Portal', { projectDir: from, stage: 'dev', env: ENV, fetch: mock.fetch });

    const exports = mock.calls.filter((c) => c.url.pathname === '/clients/deploy/export');
    expect(exports.map((c) => Object.fromEntries(c.url.searchParams))).toEqual([
      { resources: 'apps', include: 'apps', stage: 'dev' },
      { resources: 'app_customer_portal', include: 'source,apps', stage: 'dev' },
    ]);
    expect(mock.calls.every((c) => c.method === 'GET')).toBe(true);
    expect(exports[0]!.headers['authorization']).toContain('dk_dev');
    expect(mock.calls.filter((c) => c.url.host === 'files.example.test').every((c) => c.headers['authorization'] === undefined)).toBe(true);
  });

  it('writes the app and what it uses, keeping the logicalIds the export gave', async () => {
    const from = tmpDir();
    const r = await adoptApp('apSq1', { projectDir: from, stage: 'dev', tenant: 'tnDev01', env: ENV, fetch: exportServer().fetch });

    expect(r.dir).toBe(join(from, 'customer-portal'));
    expect(r.app).toEqual({ logicalId: 'app_customer_portal', name: 'Customer Portal', id: 'apSq1' });
    expect(r.resources).toEqual({ apps: ['app_customer_portal'], tables: ['table_customers'], tools: ['tool_lookup'] });
    expect(r.files.sort()).toEqual([
      '.github/workflows/deploy.yml',
      '.gitignore',
      'README.md',
      'apps/app_customer_portal/autessa.config.json',
      'apps/app_customer_portal/index.html',
      'autessa.stages.yaml',
      'autessa.yaml',
      'package.json',
      'tools/tool_lookup.as',
    ]);
    const doc = parseYaml(readFileSync(join(r.dir, 'autessa.yaml'), 'utf8'));
    expect(doc.name).toBe('customer-portal');
    expect(doc.resources.tables[0].logicalId).toBe('table_customers');
    expect(doc.resources.tools[0].logicalId).toBe('tool_lookup');
    expect(doc.apps).toEqual([{ logicalId: 'app_customer_portal', name: 'Customer Portal', dir: 'apps/app_customer_portal' }]);
    expect(readFileSync(join(r.dir, 'tools/tool_lookup.as'), 'utf8')).toBe(TOOL_SOURCE);
    expect(readFileSync(join(r.dir, 'apps/app_customer_portal/autessa.config.json'), 'utf8')).toBe(CONFIG_JSON);
    expect(r.warnings).toEqual(['Left out: tool Draft helper (a draft)']);
  });

  it('writes a stage for the tenant, a package.json with the SDK and a .gitignore', async () => {
    const r = await adoptApp('Customer Portal', { projectDir: tmpDir(), stage: 'dev', tenant: 'tnDev01', env: ENV, fetch: exportServer().fetch });

    expect(parseYaml(readFileSync(join(r.dir, 'autessa.stages.yaml'), 'utf8'))).toEqual({
      stages: [{ name: 'dev', tenant: 'tnDev01', deployKeyEnv: 'AUTESSA_DEPLOY_KEY_DEV' }],
    });
    const pkg = JSON.parse(readFileSync(join(r.dir, 'package.json'), 'utf8'));
    expect(pkg.devDependencies['@autessa/cdk']).toBeDefined();
    expect(pkg.scripts).toEqual({ check: 'autessa-cdk test --before-deploy', diff: 'autessa-cdk diff --stage dev', deploy: 'autessa-cdk deploy --stage dev' });
    expect(readFileSync(join(r.dir, '.gitignore'), 'utf8')).toContain('.autessa/');
    expect(r.tenant).toBe('tnDev01');
    expect(r.deployKeyEnv).toBe('AUTESSA_DEPLOY_KEY_DEV');
  });

  it("uses the stage's tenant and deploy key from autessa.stages.yaml when it is there", async () => {
    const from = tmpDir({ 'autessa.stages.yaml': 'stages:\n  - name: prod\n    tenant: tnProd01\n    deployKeyEnv: PROD_KEY\n    limits: { maxTools: 400 }\n' });
    const mock = exportServer();
    const r = await adoptApp('Customer Portal', { projectDir: from, stage: 'prod', dir: 'adopted', env: { PROD_KEY: 'dk_prod' }, fetch: mock.fetch });

    expect(r.dir).toBe(join(from, 'adopted'));
    expect(mock.calls[0]!.headers['authorization']).toContain('dk_prod');
    expect(parseYaml(readFileSync(join(r.dir, 'autessa.stages.yaml'), 'utf8'))).toEqual({
      stages: [{ name: 'prod', tenant: 'tnProd01', deployKeyEnv: 'PROD_KEY', limits: { maxTools: 400 } }],
    });
    const wf = parseYaml(readFileSync(join(r.dir, '.github/workflows/deploy.yml'), 'utf8'));
    expect(wf.jobs.deploy.environment).toBe('production');
    expect(wf.jobs.deploy.env).toEqual({ PROD_KEY: '${{ secrets.PROD_KEY }}' });
    expect(wf.jobs.preview.env).toEqual({ PROD_KEY: '${{ secrets.AUTESSA_PREVIEW_KEY_PROD }}' });
  });

  it("writes a placeholder tenant, and says to fill it in, when no tenant is given", async () => {
    const r = await adoptApp('Customer Portal', { projectDir: tmpDir(), stage: 'dev', env: ENV, fetch: exportServer().fetch });

    expect(r.tenant).toBe(TENANT_PLACEHOLDER);
    expect(r.nextSteps.some((s) => s.includes(`in place of ${TENANT_PLACEHOLDER}`))).toBe(true);
  });

  it('checks the written project offline and finds nothing wrong', async () => {
    const r = await adoptApp('Customer Portal', { projectDir: tmpDir(), stage: 'dev', tenant: 'tnDev01', env: ENV, fetch: exportServer().fetch });

    expect(r.checks.errors).toEqual([]);
    const built = JSON.parse(readFileSync(join(r.dir, '.autessa', 'manifest.json'), 'utf8'));
    expect(built.apps[0].logicalId).toBe('app_customer_portal');
    expect(built.apps[0].files.map((f: { path: string }) => f.path).sort()).toEqual(['autessa.config.json', 'index.html']);
    expect(built.resources.tools[0].source.hash).toBe(sha(TOOL_SOURCE));
  });

  it('writes nothing when a file it would write is already there', async () => {
    const from = tmpDir({ 'customer-portal/README.md': 'mine\n', 'customer-portal/tools/tool_lookup.as': 'mine\n' });
    const mock = exportServer();

    await expect(adoptApp('Customer Portal', { projectDir: from, stage: 'dev', env: ENV, fetch: mock.fetch })).rejects.toThrow(
      /Not overwriting what is already in .*customer-portal: README.md, tools\/tool_lookup.as\. Choose another folder with --dir\./,
    );
    expect(readFileSync(join(from, 'customer-portal/README.md'), 'utf8')).toBe('mine\n');
    expect(readFileSync(join(from, 'customer-portal/tools/tool_lookup.as'), 'utf8')).toBe('mine\n');
    expect(existsSync(join(from, 'customer-portal/autessa.yaml'))).toBe(false);
    expect(mock.calls.some((c) => c.url.host === 'files.example.test')).toBe(false);
  });

  it('refuses, writing nothing, when the export does not say which tenant id each resource is', async () => {
    const from = tmpDir();

    await expect(adoptApp('Customer Portal', { projectDir: from, stage: 'dev', env: ENV, fetch: exportServer({ tenantIds: false }).fetch })).rejects.toThrow(
      "This Autessa can't adopt an app yet",
    );
    expect(existsSync(join(from, 'customer-portal'))).toBe(false);
  });

  it('refuses without a deploy key', async () => {
    await expect(adoptApp('Customer Portal', { projectDir: tmpDir(), stage: 'dev', env: {}, fetch: exportServer().fetch })).rejects.toThrow(
      'No deploy key for dev. Set AUTESSA_DEPLOY_KEY_DEV. A company admin',
    );
  });
});

describe('adopt-app: the README and the workflow', () => {
  it('the README says how the repo manages the app, and what the first deploy does', async () => {
    const r = await adoptApp('Customer Portal', { projectDir: tmpDir(), stage: 'dev', tenant: 'tnDev01', env: ENV, fetch: exportServer().fetch });
    const readme = readFileSync(join(r.dir, 'README.md'), 'utf8');

    expect(readme).toContain('# Customer Portal');
    expect(readme).toContain('**Edits made in the web app are overwritten by the next deploy.**');
    expect(readme).toContain('npx autessa-cdk deploy --stage dev --adopt');
    expect(readme).toContain("Later deploys, including the ones the workflow runs on push to main, don't need `--adopt`.");
    expect(readme).toContain("The first deploy publishes the app's draft");
    expect(readme).toContain('Binary files (images, fonts, PDFs) may not survive the export.');
    expect(readme).toContain('(its visitor grants) is left as it is');
    expect(readme).toContain('Add the repository secret `AUTESSA_PREVIEW_KEY_DEV`');
    expect(readme).toContain('add the environment secret `AUTESSA_DEPLOY_KEY_DEV`');
    expect(readme).toContain('- tables: `table_customers`');
    expect(readme).toContain('- Left out: tool Draft helper (a draft)');
  });

  it('the workflow splits keys: pull requests preview with a preview-only repository secret, pushes deploy from a GitHub environment', () => {
    const text = workflowFor('dev', 'AUTESSA_DEPLOY_KEY_DEV');
    const wf = parseYaml(text);

    expect(DEPLOY_ACTION).toMatch(/^Autessa-Inc\/autessa-deploy-action(-internal)?@[0-9a-f]{40}$/);
    expect(Object.keys(wf.on)).toEqual(['pull_request', 'push', 'workflow_dispatch']);
    expect(wf.on.push.branches).toEqual(['main']);
    expect(Object.keys(wf.on.workflow_dispatch.inputs)).toEqual(['adopt', 'allow_widen']);
    expect(wf.permissions).toEqual({ contents: 'read' });
    expect(wf.concurrency).toBeUndefined();
    expect(Object.keys(wf.jobs)).toEqual(['preview', 'deploy']);

    const preview = wf.jobs.preview;
    expect(preview.if).toBe("github.event_name == 'pull_request'");
    expect(preview.environment).toBeUndefined();
    expect(preview.permissions).toEqual({ contents: 'read', 'pull-requests': 'write' });
    expect(preview.concurrency).toEqual({ group: 'autessa-preview-${{ github.ref }}', 'cancel-in-progress': true });
    expect(preview.env).toEqual({ AUTESSA_DEPLOY_KEY_DEV: '${{ secrets.AUTESSA_PREVIEW_KEY_DEV }}' });
    expect(preview.steps[0].env).toEqual({ KEY: '${{ secrets.AUTESSA_PREVIEW_KEY_DEV }}' });
    expect(preview.steps[0].run).toContain('Add the repository secret AUTESSA_PREVIEW_KEY_DEV to turn this on');
    expect(preview.steps[1].uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
    expect(preview.steps[2]).toEqual({ if: "steps.key.outputs.configured == 'true'", uses: DEPLOY_ACTION, with: { command: 'diff', stages: 'dev' } });

    const deploy = wf.jobs.deploy;
    expect(deploy.if).toContain("github.ref == 'refs/heads/main'");
    expect(deploy.if).not.toContain('pull_request');
    expect(deploy.environment).toBe('dev');
    expect(deploy.concurrency).toEqual({ group: 'autessa-deploy-dev', 'cancel-in-progress': false });
    expect(deploy.env).toEqual({ AUTESSA_DEPLOY_KEY_DEV: '${{ secrets.AUTESSA_DEPLOY_KEY_DEV }}' });
    expect(deploy.steps[0].run).toContain('Add the environment secret AUTESSA_DEPLOY_KEY_DEV in the GitHub environment dev to turn this on');
    expect(deploy.steps[2]).toEqual({
      if: "steps.key.outputs.configured == 'true'",
      uses: DEPLOY_ACTION,
      with: { command: 'deploy', stages: 'dev', adopt: '${{ inputs.adopt == true }}', 'allow-widen': '${{ inputs.allow_widen == true }}' },
    });
    // The deploy key never reaches a pull request job.
    expect(JSON.stringify(preview)).not.toContain('secrets.AUTESSA_DEPLOY_KEY_DEV');
  });

  it('names folders and deploy key variables plainly', () => {
    expect(folderNameFor('Customer Portal!')).toBe('customer-portal');
    expect(folderNameFor('2026 Plan')).toBe('app-2026-plan');
    expect(deployKeyEnvFor('dev')).toBe('AUTESSA_DEPLOY_KEY_DEV');
    expect(deployKeyEnvFor('deploy/pse-1')).toBe('AUTESSA_DEPLOY_KEY_DEPLOY_PSE_1');
    expect(previewKeySecretFor('deploy/pse-1')).toBe('AUTESSA_PREVIEW_KEY_DEPLOY_PSE_1');
    expect(environmentFor('prod')).toBe('production');
    expect(environmentFor('staging')).toBe('staging');
  });
});

describe('adopt-app: the CLI', () => {
  const io = (cwd: string, fetchFn: typeof fetch, env: Record<string, string | undefined> = ENV) => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, io: { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s), isTTY: false, env, cwd, fetch: fetchFn } };
  };

  it('prints a machine-readable summary with --json', async () => {
    const t = io(tmpDir(), exportServer().fetch);
    const code = await runCli(['adopt-app', 'Customer Portal', '--stage', 'dev', '--tenant', 'tnDev01', '--json'], t.io);

    expect(code).toBe(0);
    const summary = JSON.parse(t.out.join('\n'));
    expect(Object.keys(summary)).toEqual(['app', 'stage', 'tenant', 'deployKeyEnv', 'dir', 'resources', 'files', 'warnings', 'checks', 'nextSteps']);
    expect(summary.app).toEqual({ logicalId: 'app_customer_portal', name: 'Customer Portal', id: 'apSq1' });
    expect(summary.resources).toEqual({ apps: ['app_customer_portal'], tables: ['table_customers'], tools: ['tool_lookup'] });
    expect(summary.checks).toEqual({ errors: [], warnings: [] });
    expect(summary.nextSteps[0]).toBe('Create a GitHub repository and push this folder to its main branch.');
    expect(summary.nextSteps.join('\n')).toContain('npx autessa-cdk deploy --stage dev --adopt');
  });

  it('prints what it wrote and the next steps', async () => {
    const t = io(tmpDir(), exportServer().fetch);
    const code = await runCli(['adopt-app', 'apSq1', '--stage', 'dev'], t.io);

    expect(code).toBe(0);
    const text = t.out.join('\n');
    expect(text).toMatch(/^Wrote 9 files to .*customer-portal: the app "Customer Portal" \(id apSq1\) and 1 tables, 1 tools\./);
    expect(text).toContain('  Note: Left out: tool Draft helper (a draft)');
    expect(text).toContain('Offline checks passed.');
    expect(text).toContain('Next steps:\n');
    expect(text).toContain('  2. Add the repository secret AUTESSA_PREVIEW_KEY_DEV');
    expect(text).toContain('  3. Create the GitHub environment dev');
  });

  it('exits 2 on an ambiguous app, a missing --stage, or files in the way', async () => {
    const ambiguous = io(tmpDir(), exportServer().fetch);
    expect(await runCli(['adopt-app', 'Staff', '--stage', 'dev'], ambiguous.io)).toBe(2);
    expect(ambiguous.err.join('\n')).toContain('2 apps are named "Staff"');

    const noStage = io(tmpDir(), exportServer().fetch);
    expect(await runCli(['adopt-app', 'Staff'], noStage.io)).toBe(2);
    expect(noStage.err.join('\n')).toContain('Usage: autessa-cdk adopt-app <app name or id> --stage <name>');

    const taken = io(tmpDir({ 'customer-portal/autessa.yaml': 'x' }), exportServer().fetch);
    expect(await runCli(['adopt-app', 'Customer Portal', '--stage', 'dev'], taken.io)).toBe(2);
    expect(taken.err.join('\n')).toContain('Not overwriting');
  });
});

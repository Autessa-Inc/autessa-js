/**
 * Grants on every kind the deploy API shares: types, secretRefs (USE or REVEAL), appKeys (use-only), phoneNumbers and
 * workQueues, each with the resource in deploy order, and the levels the deploy API refuses. The same cases are in the
 * Python and Java SDKs (test_grants.py / GrantsTest).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AppKey, Grant, PhoneNumber, Project, SecretRef, Table, Team, Tool, Type, WorkQueue, beforeDeploy, changeWidens, projectToManifest, yamlToManifest, type GrantLevel } from '../src/internal';
import { checkManifest } from '../src/harness/core';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const build = (p: Project): any => projectToManifest(p, tmpdir()).manifest;
const REVIEWERS = { type: 'TEAM', name: 'Reviewers' };
const EXPECTED_GRANTS = [
  { resource: 'library', principal: REVIEWERS, level: 'USE' },
  { resource: 'vendor', principal: REVIEWERS, level: 'REVEAL' },
  { resource: 'siteKey', principal: REVIEWERS, level: 'USE' },
  { resource: 'line', principal: REVIEWERS, level: 'VIEW' },
  { resource: 'intake', principal: REVIEWERS, level: 'USE' },
];
const SECRET_LEVELS = 'Grant on "vendor": Secrets are shared for use: give USE, or REVEAL on a secret marked revealable. Manage a secret in Autessa.';
const APP_KEY_LEVELS = 'Grant on "siteKey": App keys are use-only: give USE. Nobody can view, rotate or widen a key through a grant.';
const REVEAL_ONLY = 'Grant on "intake": REVEAL is only for secretRefs.';
const NO_SHARING = 'A grant names "done" (metrics), which has no sharing. Grants can name types, secretRefs, appKeys, phoneNumbers and workQueues among the project\'s other resources.';

function share(levels: Partial<Record<'library' | 'vendor' | 'siteKey' | 'line' | 'intake', GrantLevel>> = {}): { p: Project; grants: Grant[] } {
  const p = new Project({ name: 'share' });
  const reviewers = new Team(p, 'tm_reviewers', { name: 'Reviewers', leads: ['ada@example.com'] });
  const visits = new Table(p, 'Visits', { columns: [{ name: 'page', type: 'SHORT_TEXT' }] });
  const track = new Tool(p, 'Track', { tool: { toolConfig: { toolType: 'API_CALL', config: {} } } });
  const kinds = {
    library: new Type(p, 'library', { script: 'class Order {}' }),
    vendor: new SecretRef(p, 'vendor', { name: 'VENDOR_KEY' }),
    siteKey: new AppKey(p, 'siteKey', { secretName: 'SITE_KEY', allowedHosts: ['example.com'], boundTools: [track], scopes: [{ ref: visits, operations: ['WRITE'] }] }),
    line: new PhoneNumber(p, 'line', { number: '+12065550100', routing: { externalAgent: { url: 'wss://agent.example.com/calls', mode: 'TEXT' } } }),
    intake: new WorkQueue(p, 'intake'),
  };
  const want = { library: 'USE', vendor: 'REVEAL', siteKey: 'USE', line: 'VIEW', intake: 'USE', ...levels } as const;
  const grants = (Object.keys(kinds) as Array<keyof typeof kinds>).map((k) => new Grant(p, `g_${k}`, { principal: { team: reviewers }, resource: kinds[k], level: want[k] }));
  return { p, grants };
}

/** The same project as autessa.yaml, with one grant. */
const doc = (resource: string, level: string) => ({
  metadata: { name: 'share' },
  resources: {
    tables: [{ logicalId: 'Visits', schema: { tableName: 'Visits', columnDefinitions: [{ columnName: 'page', columnType: 'SHORT_TEXT' }] } }],
    tools: [{ logicalId: 'Track', tool: { name: 'Track', toolConfig: { toolType: 'API_CALL', config: {} } } }],
    secretRefs: [{ logicalId: 'vendor', name: 'VENDOR_KEY' }],
    appKeys: [{ logicalId: 'siteKey', secretName: 'SITE_KEY', allowedHosts: ['example.com'], boundTools: ['Track'], scopes: [{ ref: 'Visits', operations: ['WRITE'] }] }],
    workQueues: [{ logicalId: 'intake', name: 'intake' }],
    metrics: [{ logicalId: 'done', name: 'Done' }],
  },
  permissions: { grants: [{ resource, principal: { type: 'COMPANY' }, level }] },
});
const checked = (resource: string, level: string): string[] =>
  checkManifest({ manifest: { schemaVersion: 2, ...doc(resource, level) }, sources: {}, localSecrets: null, parse: () => '' }).errors.map((e: { message: string }) => e.message);

describe('grants on every kind', () => {
  it('build for types, secretRefs, appKeys, phoneNumbers and workQueues, each after its resource', () => {
    const { p, grants } = share();
    expect(build(p).permissions.grants).toEqual(EXPECTED_GRANTS);
    expect(grants.map((g) => g.dependencies())).toEqual(EXPECTED_GRANTS.map((g) => [g.resource, 'tm_reviewers']));
  });

  it('a work queue grant builds, in autessa.yaml too, and the local checks take it', () => {
    expect((yamlToManifest(doc('intake', 'USE'), tmpdir()).manifest as any).permissions.grants).toEqual([{ resource: 'intake', principal: { type: 'COMPANY' }, level: 'USE' }]);
    expect(checked('intake', 'USE')).toEqual([]);
    expect(checked('vendor', 'REVEAL')).toEqual([]);
  });

  it('refuse EDIT or ADMIN on a secretRef, anything but USE on an app key, and REVEAL elsewhere', () => {
    expect(() => build(share({ vendor: 'ADMIN' }).p)).toThrow(SECRET_LEVELS);
    expect(() => build(share({ vendor: 'EDIT' }).p)).toThrow(SECRET_LEVELS);
    expect(() => build(share({ siteKey: 'EDIT' }).p)).toThrow(APP_KEY_LEVELS);
    expect(() => build(share({ siteKey: 'REVEAL' }).p)).toThrow(APP_KEY_LEVELS);
    expect(() => build(share({ intake: 'REVEAL' }).p)).toThrow(REVEAL_ONLY);
    for (const [resource, level, refusal] of [['vendor', 'ADMIN', SECRET_LEVELS], ['siteKey', 'EDIT', APP_KEY_LEVELS], ['siteKey', 'REVEAL', APP_KEY_LEVELS], ['intake', 'REVEAL', REVEAL_ONLY], ['done', 'VIEW', NO_SHARING]] as const) {
      expect(() => yamlToManifest(doc(resource, level), tmpdir())).toThrow(refusal);
      expect(checked(resource, level)).toContain(refusal);
    }
  });

  it('in the local runner: REVEAL on a sealed secret (an app key) and EDIT on an app key are refused before deploy', async () => {
    for (const level of ['REVEAL', 'EDIT']) {
      const dir = mkdtempSync(join(tmpdir(), 'autessa-grants-'));
      try {
        writeFileSync(join(dir, 'autessa.yaml'), JSON.stringify(doc('siteKey', level)));
        await expect(beforeDeploy({ projectDir: dir })).rejects.toThrow(APP_KEY_LEVELS);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('USE to REVEAL widens', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const change = (before: string, after: string): any => ({ action: 'UPDATE', permission: { before: { level: before }, after: { level: after } } });
    expect(changeWidens(change('USE', 'REVEAL'))).toBe(true);
    expect(changeWidens(change('REVEAL', 'USE'))).toBe(false);
  });
});

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { PreviewResponse } from '@autessa/core';
import { build, renderDiff } from '../src/internal';

const readme = readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8');

/** The fenced block that follows `after` in the README. */
function block(after: string): string {
  const at = readme.indexOf(after);
  expect(at, after).toBeGreaterThanOrEqual(0);
  const open = readme.indexOf('```', at);
  const start = readme.indexOf('\n', open) + 1;
  return readme.slice(start, readme.indexOf('```', start)).replace(/\r\n/g, '\n').trimEnd();
}

describe('the CDK README quickstart', () => {
  it("its expected diff is what its own config produces, rendered the way the server reports it", async () => {
    const src = fileURLToPath(new URL('../src/index.ts', import.meta.url)).split('\\').join('/');
    const dir = mkdtempSync(join(tmpdir(), 'cdk-readme-'));
    const files: Record<string, string> = {
      'autessa.config.ts': block('`autessa.config.ts`:').replace("from '@autessa/cdk'", `from '${src}'`),
      'tools/lookup-order.as': block('`tools/lookup-order.as`:'),
      'autessa.stages.yaml': block('`autessa.stages.yaml`:'),
    };
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), body);
    }
    const { manifest } = await build({ projectDir: dir, stage: 'dev' });
    const m = manifest as unknown as {
      resources: Record<string, Array<{ logicalId: string }>>;
      permissions?: { grants?: Array<{ resource: string; principal: { type: string; name?: string }; level: string }> };
    };
    // As the deploy API reports a first preview: every resource created under its manifest kind, then each grant
    // under its resource's logicalId with the principal's label.
    const changes: NonNullable<PreviewResponse['changes']> = [];
    for (const kind of ['tables', 'tools', 'agents']) for (const r of m.resources[kind] ?? []) changes.push({ logicalId: r.logicalId, kind, action: 'CREATE' });
    for (const g of m.permissions?.grants ?? []) {
      changes.push({ logicalId: g.resource, kind: 'grant', action: 'CREATE', permission: { subject: `${g.principal.type}:${g.principal.name}`, after: g.level, widens: true } } as never);
    }
    const tenant = /tenant:\s*(\S+)/.exec(files['autessa.stages.yaml']!)![1]!;
    expect(renderDiff('dev', tenant, { changes })).toBe(block('Expected output on an empty tenant:'));
  });
});

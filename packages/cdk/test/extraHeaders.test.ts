import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { asyncModelTurn, modelCredentials } from '../src/harness/models';
import { mockFetch, noSleep } from '../../core/test/mockFetch';

const ENV = { AUTESSA_API_KEY: 'k:s', AUTESSA_EXTRA_HEADERS: '{"X-Example": "on"}' };

describe('extra headers on local agent runs', () => {
  it('go with each model turn', async () => {
    const mock = mockFetch([{ json: { ok: true } }]);
    await asyncModelTurn(modelCredentials({ env: ENV })!, { fetch: mock.fetch, sleep: noSleep })({} as never);
    expect(mock.calls[0]!.headers).toMatchObject({ 'x-example': 'on', authorization: 'k:s' });
  });

  it('a malformed value stops the run before anything is sent', () => {
    expect(() => modelCredentials({ env: { ...ENV, AUTESSA_EXTRA_HEADERS: '{"Authorization": "secret"}' } })).toThrow(/can't set Authorization/);
  });

  it('go with the synchronous turns too, which a child process sends', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => {
      seen.push(req.headers);
      req.resume().on('end', () => res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}'));
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const models = JSON.stringify(join(__dirname, '../src/harness/models.ts'));
      const script = `const m = require('jiti').createJiti(process.cwd() + '/x.js')(${models}); console.log(JSON.stringify(m.syncModelTurn(m.modelCredentials())({})));`;
      const out = await new Promise<string>((ok, fail) =>
        execFile(process.execPath, ['-e', script], { env: { ...process.env, ...ENV, AUTESSA_BASE_URL: url } }, (e, stdout) => (e ? fail(e) : ok(stdout))));
      expect(JSON.parse(out)).toEqual({ status: 200, body: { ok: true } });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ 'x-example': 'on', authorization: 'k:s' });
      expect(seen[0]!['user-agent']).toContain('(local-agent)');
    } finally {
      server.close();
    }
  });
});

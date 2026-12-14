/**
 * /.well-known/* on the Tax MCP: the Server Card, and a real 404 for the rest. 2fin
 *
 * The GET catch-all answered ANY path 200 with the landing banner, so
 * /.well-known/oauth-protected-resource looked like auth metadata for a server
 * that has no auth. Only the MCP Server Card (SEP-1649) lives under
 * /.well-known now; everything else there is 404 JSON. `/` keeps its faces.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const staged = join(mkdtempSync(join(tmpdir(), 'taxmcp-test-')), 'worker.mjs');
writeFileSync(staged, readFileSync(join(root, 'dist', 'worker.js')));
const worker = (await import(pathToFileURL(staged).href)).default;

const get = (path, headers = {}) =>
  worker.fetch(new Request(`https://taxmcp.ai2fin.com${path}`, { method: 'GET', headers: { 'user-agent': 'curl/8.0', ...headers } }));
const rpc = async (method) => {
  const res = await worker.fetch(
    new Request('https://taxmcp.ai2fin.com', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { protocolVersion: '2025-06-18', capabilities: {} } }),
    }),
  );
  return (await res.json()).result;
};

test('the Server Card is JSON with serverInfo, the real endpoint, no auth and every tool', async () => {
  const res = await get('/.well-known/mcp/server-card.json');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
  const card = await res.json();
  const init = await rpc('initialize');
  assert.deepEqual(card.serverInfo, init.serverInfo);
  assert.deepEqual(card.capabilities, init.capabilities);
  assert.deepEqual(card.transport, { type: 'streamable-http', endpoint: 'https://taxmcp.ai2fin.com' });
  assert.equal(card.authentication.required, false);
  const { tools } = await rpc('tools/list');
  assert.deepEqual(card.tools.map((t) => t.name), tools.map((t) => t.name));
  assert.ok(tools.length >= 10);
  assert.match(card.disclaimer, /not personal tax or financial advice/);
});

test('every other /.well-known path is 404 JSON, never the 200 banner', async () => {
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server', '/.well-known/mcp.json', '/.well-known', '/.well-known/mcp/']) {
    for (const accept of ['application/json', 'text/html', '*/*']) {
      const res = await get(path, { accept });
      assert.equal(res.status, 404, `${path} (${accept})`);
      assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
      const body = await res.json();
      assert.equal(body.error, 'not_found');
    }
  }
});

test('the banner, landing page and discovery JSON on / are unchanged', async () => {
  const card = await get('/');
  assert.equal(card.status, 200);
  assert.match(await card.text(), /FIN'S TAX MCP/);
  const html = await get('/', { accept: 'text/html', 'user-agent': 'Mozilla/5.0' });
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-type') ?? '', /text\/html/);
  const json = await get('/', { accept: 'application/json', 'user-agent': 'agent' });
  assert.equal((await json.json()).name, 'ai2fin-tax');
});

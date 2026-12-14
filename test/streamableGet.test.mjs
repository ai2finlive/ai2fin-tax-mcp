/**
 * The one GET a Streamable HTTP client sends must get the spec's answer. 2fin
 *
 * After initialize, MCP clients built on the official SDK — including directory
 * health checkers such as Glama's — open GET with Accept: text/event-stream.
 * The spec: return an SSE stream or 405. This server returned 200 with a
 * discovery card, which the SDK tried to read as a stream, retried and failed —
 * and Glama listed a healthy server as "Unhealthy, 0% uptime". Browsers, curl
 * and plain agents must keep their three faces.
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

const get = (accept, ua = 'node') =>
  worker.fetch(new Request('https://taxmcp.ai2fin.com', { method: 'GET', headers: { accept, 'user-agent': ua } }));

test('a GET asking for an event stream gets 405, with POST allowed', async () => {
  const res = await get('text/event-stream');
  assert.equal(res.status, 405);
  assert.match(res.headers.get('allow') ?? '', /POST/);
});

test('the media type is matched case-insensitively (RFC 9110)', async () => {
  assert.equal((await get('Text/Event-Stream')).status, 405);
  assert.equal((await get('TEXT/HTML')).status, 200);
});

test('a browser still gets the landing page', async () => {
  const res = await get('text/html,application/xhtml+xml');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/html/);
});

test('a plain agent GET still gets JSON discovery', async () => {
  const res = await get('application/json');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /application\/json/);
});

test('/health is unaffected by an event-stream Accept', async () => {
  const res = await worker.fetch(new Request('https://taxmcp.ai2fin.com/health', { headers: { accept: 'text/event-stream' } }));
  assert.equal(res.status, 200);
});

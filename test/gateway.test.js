import test from 'node:test';
import assert from 'node:assert/strict';
import { TokenBucket, Router, createGateway } from '../src/gateway.js';

const ok = (name, models = ['llama']) => ({ name, models, handler: async (r) => ({ text: `${name}:${r.messages.at(-1).content}` }) });
const broken = (name, models = ['llama']) => ({ name, models, handler: async () => { throw new Error('boom'); } });

test('token bucket refills over time', () => {
  let t = 0;
  const b = new TokenBucket(2, 1, () => t);
  assert.ok(b.take()); assert.ok(b.take()); assert.ok(!b.take());
  t = 1500;
  assert.ok(b.take());
  assert.ok(!b.take());
});

test('router prefers the backend with fewer in-flight requests', async () => {
  const r = new Router([ok('a'), ok('b')]);
  r.backends[0].inflight = 3;
  assert.equal((await r.complete({ model: 'llama', messages: [{ content: 'hi' }] })).backend, 'b');
});

test('router fails over when a backend errors', async () => {
  const r = new Router([broken('bad'), ok('good')]);
  r.backends[1].inflight = 1; // make the broken one tried first
  const out = await r.complete({ model: 'llama', messages: [{ content: 'x' }] });
  assert.equal(out.backend, 'good');
});

test('a repeatedly failing backend is taken out of rotation, then returns after cooldown', async () => {
  let t = 0;
  const r = new Router([broken('bad'), ok('good')], { failureThreshold: 2, cooldownMs: 1000, now: () => t });
  const req = { model: 'llama', messages: [{ content: 'x' }] };
  for (let i = 0; i < 2; i++) { r.backends[1].inflight = 1; await r.complete(req); }
  r.backends[1].inflight = 0;
  assert.deepEqual(r.candidates('llama').map((b) => b.name), ['good']);
  t = 1500;
  assert.equal(r.candidates('llama').length, 2);
});

test('unknown model gives 503', async () => {
  const r = new Router([ok('a')]);
  await assert.rejects(r.complete({ model: 'gpt-x', messages: [] }), (e) => e.status === 503);
});

async function boot(opts = {}) {
  const server = createGateway({ keys: new Set(['k1']), router: new Router([ok('a')]), ...opts });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, init = {}, key = 'k1') =>
    fetch(base + path, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } });
  return { server, call };
}

test('gateway rejects missing or wrong keys', async () => {
  const { server, call } = await boot();
  assert.equal((await call('/v1/usage', {}, 'nope')).status, 401);
  server.close();
});

test('gateway serves a chat request and tracks usage', async () => {
  const { server, call } = await boot();
  const r = await call('/v1/chat', { method: 'POST', body: JSON.stringify({ model: 'llama', messages: [{ role: 'user', content: 'hello' }] }) });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).text, 'a:hello');
  const u = await (await call('/v1/usage')).json();
  assert.deepEqual(u, { requests: 1, promptChars: 5 });
  server.close();
});

test('gateway validates the payload', async () => {
  const { server, call } = await boot();
  assert.equal((await call('/v1/chat', { method: 'POST', body: '{}' })).status, 400);
  assert.equal((await call('/v1/chat', { method: 'POST', body: 'not json' })).status, 400);
  server.close();
});

test('gateway rate limits per key', async () => {
  const { server, call } = await boot({ ratePerMin: 2, now: () => 0 });
  assert.equal((await call('/v1/usage')).status, 200);
  assert.equal((await call('/v1/usage')).status, 200);
  assert.equal((await call('/v1/usage')).status, 429);
  server.close();
});

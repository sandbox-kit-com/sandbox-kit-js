// Files of an App and a Device, against a small server in memory.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, App, Device } from '../dist/iot/index.js';

const url = 'https://iot.example/v1/w/ws1';

/** answer(request) may give [status, body]; without it, files are kept as the real server does. */
function server(answer = () => null) {
  const s = { requests: [], files: new Map(), keys: new Map(), tokens: 0, good: new Set() };
  s.clock = { now: () => Date.now(), setTimeout: (run, ms) => { s.waited = (s.waited ?? []).concat(ms); return setTimeout(run, ms >= 15000 ? ms : 0); }, clearTimeout };
  s.fetch = async (u, init) => {
    const { pathname, searchParams } = new URL(u), path = pathname.replace('/v1/w/ws1', '');
    const r = { method: init.method, path, q: Object.fromEntries(searchParams), headers: init.headers, body: init.body };
    s.requests.push(r);
    const json = (body, status = 200) => new Response(JSON.stringify({ ok: status < 400, ...body }), { status });
    if (path === '/hello') {
      const token = 'tt_' + ++s.tokens;
      s.good = new Set([token]);
      return json({ temporary_token: token, device: 'cam', authentication: 'none', epoch_ms: Date.now(), expires: new Date(Date.now() + 3600_000).toISOString(), next_sync: 60 });
    }
    if (path === '/sync') return json({ next_sync: 60 });
    const f = answer(r, s);
    if (f === 'lost') throw new TypeError('lost');
    if (f) return json(...f);
    const name = decodeURIComponent(path.replace(/^(\/device)?\/files\/?/, ''));
    if (r.method === 'PUT') {
      const key = init.headers['Idempotency-Key'];
      if (!s.keys.has(key)) {
        s.keys.set(key, 1);
        s.files.set(name, { name, version: (s.files.get(name)?.version ?? 0) + 1, type: init.headers['Content-Type'], meta: JSON.parse(init.headers['X-File-Meta'] ?? '{}'), data: await new Response(init.body).arrayBuffer() });
      }
    }
    const show = ({ data, ...x }) => ({ ...x, size: data.byteLength });
    if (path === '/files') return json({ files: [...s.files.values()].map(show), next_cursor: null });
    const file = s.files.get(name);
    if (!file) return json({ error: 'not_found', message: 'no such file' }, 404);
    if (r.method === 'DELETE') { s.files.delete(name); return json({}); }
    return r.method === 'GET' && r.q.info !== '1' ? new Response(file.data, { headers: { 'Content-Type': file.type } }) : json({ file: show(file) });
  };
  return s;
}

test('an app puts, reads, lists and deletes', async () => {
  const s = server(), app = new App({ url, key: 'ak_1', fetch: s.fetch, clock: s.clock });
  const bytes = new Uint8Array([0, 255, 10, 13]);
  const put = await app.files.put('signage/menu.png', bytes, { meta: { place: '店' } });
  assert.deepEqual([put.version, put.type, put.size, put.meta], [1, 'image/png', 4, { place: '店' }]);
  assert.equal(s.requests[0].headers.Authorization, 'Bearer ak_1');
  assert.match(s.requests[0].headers['X-File-Meta'], /^[\x20-\x7e]+$/);
  const got = await app.files.get('signage/menu.png');
  assert.equal(got.type, 'image/png');
  assert.deepEqual(new Uint8Array(await got.arrayBuffer()), bytes);
  assert.equal((await app.files.put('a.txt', 'はい')).size, 6);
  assert.equal((await app.files.put('b', new Blob(['x'], { type: 'text/csv' }))).type, 'text/csv');
  assert.equal((await app.files.put('b', 'x')).type, 'application/octet-stream');
  assert.equal((await app.files.info('b')).version, 2);
  assert.deepEqual((await app.files.list({ prefix: 'a', limit: undefined })).files.length, 3);
  assert.deepEqual(s.requests.at(-1).q, { prefix: 'a' });
  await app.files.get('b', { version: 1 });
  assert.deepEqual(s.requests.at(-1).q, { version: '1' });
  await app.files.delete('b');
  await assert.rejects(app.files.get('b'), (e) => e instanceof ApiError && e.status === 404 && e.code === 'not_found');
});

test('a lost answer: sent again with the same key, and one version is made', async () => {
  let lose = 1;
  const s = server();
  const fetch = async (u, init) => { const r = await s.fetch(u, init); if (init.method === 'PUT' && lose-- > 0) throw new TypeError('lost'); return r; };
  const app = new App({ url, key: 'ak_1', fetch, clock: s.clock });
  assert.equal((await app.files.put('a.txt', 'x')).version, 1);
  assert.equal(s.requests.length, 2);
  assert.equal(s.requests[0].headers['Idempotency-Key'], s.requests[1].headers['Idempotency-Key']);
});

test('a refusal is not tried again', async () => {
  const s = server(() => [{ error: 'too_large', message: 'a file is up to 262144 bytes' }, 413]);
  await assert.rejects(new App({ url, fetch: s.fetch, clock: s.clock }).files.put('a', 'x'), (e) => e.code === 'too_large');
  assert.equal(s.requests.length, 1);
});

test('a device uses its own token, and says hello when it has none or it ended', async () => {
  const s = server((r, s) => (s.good.has(r.headers.Authorization?.slice(7)) ? null : [{ error: 'unknown_token', message: 'ended' }, 401]));
  const device = new Device({ url, hardwareId: 'cam', fetch: s.fetch, clock: s.clock }), errors = [];
  device.on('error', (e) => errors.push(e.message));
  assert.equal((await device.files.put('cam1/latest.jpg', 'x')).version, 1);
  assert.deepEqual(s.requests.map((r) => r.path), ['/hello', '/device/files/cam1/latest.jpg']);
  s.good.clear();
  assert.equal((await device.files.put('cam1/latest.jpg', 'y')).version, 2);
  assert.equal(await (await device.files.get('cam1/latest.jpg')).text(), 'y');
  assert.deepEqual(s.requests.slice(2).map((r) => r.path), ['/device/files/cam1/latest.jpg', '/hello', '/device/files/cam1/latest.jpg', '/files/cam1/latest.jpg']);
  assert.deepEqual(errors, []);
});

test('a device whose token is always refused gives up', async () => {
  const s = server(() => [{ error: 'unknown_token', message: 'no' }, 401]);
  await assert.rejects(new Device({ url, hardwareId: 'cam', fetch: s.fetch, clock: s.clock }).files.get('a'), (e) => e.status === 401);
  assert.deepEqual(s.requests.map((r) => r.path), ['/hello', '/files/a', '/hello', '/files/a']);
});

test('a command that sends a file while the device runs', async (t) => {
  let handed = false;
  const s = server(), base = s.fetch;
  s.fetch = async (u, init) => {
    if (!u.endsWith('/sync')) return base(u, init);
    const first = !handed; handed = true;
    s.results = JSON.parse(init.body).results ?? s.results;
    return new Response(JSON.stringify({ ok: true, next_sync: 60, ...(first ? { commands: [{ id: '1', name: 'photo', args: {} }], last_command: 1 } : {}) }));
  };
  const device = new Device({ url, hardwareId: 'cam', fetch: s.fetch, clock: s.clock, batchMs: 0 });
  t.after(() => device.stop());
  device.onCommand('photo', async () => { const f = await device.files.put('cam1/latest.jpg', 'x'); return { version: f.version }; });
  device.start();
  await device.sync();
  for (let i = 0; i < 100 && !s.results; i++) { await new Promise((r) => setTimeout(r, 10)); if (!s.results) await device.sync(); }
  assert.deepEqual(s.results, [{ id: '1', status: 'done', result: { version: 1 } }]);
  assert.equal(s.tokens, 1);
});

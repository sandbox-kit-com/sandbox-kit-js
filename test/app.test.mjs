// App against a small server in memory, in virtual time.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { App } from '../dist/iot/index.js';

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r)); };

class Clock {
  time = 0; timers = new Map(); last = 0;
  now() { return this.time; }
  setTimeout(run, ms) { this.timers.set(++this.last, { at: this.time + ms, run }); return this.last; }
  clearTimeout(id) { this.timers.delete(id); }
  async pass(ms) {
    const end = this.time + ms;
    await settle();
    for (;;) {
      const due = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.time = due[1].at;
      due[1].run();
      await settle();
    }
    this.time = end;
  }
}

/** What /watch and the reads answer, as the real server does. */
function setup(options = {}) {
  const clock = new Clock();
  const s = {
    versions: { 'ch:room': 1, 'd:lamp': 1, 'v:mode': 1, 'c:7': 'queued' },
    requests: [], waits: [], fail: null, next: 0, clock,
    bump(key, v) { this.versions[key] = v ?? this.versions[key] + 1; for (const w of [...this.waits]) w.check(); },
  };
  const json = (body, status = 200, headers = {}) => new Response(JSON.stringify({ ok: status < 400, ...body }), { status, headers });
  const fetch = (url, init) => new Promise((resolve, reject) => {
    const u = new URL(url), raw = u.pathname.replace(/^\/v1\/w\/[^/]+/, ''), path = decodeURIComponent(raw), q = Object.fromEntries(u.searchParams);
    s.requests.push({ method: init.method, path, q, headers: init.headers, body: init.body && JSON.parse(init.body) });
    init.signal.addEventListener('abort', () => { s.waits = s.waits.filter((w) => w.reject !== reject); reject(new Error('aborted')); });
    if (s.fail) { const f = s.fail(path, init); if (f === 'lost') return reject(new TypeError('lost')); if (f) return resolve(json(...f)); }
    if (path === '/watch') {
      const names = [...(q.channels?.split(',') ?? []).map((n) => 'ch:' + n), ...(q.devices?.split(',') ?? []).map((n) => 'd:' + n), ...(q.vars?.split(',') ?? []).map((n) => 'v:' + n), ...(q.commands?.split(',') ?? []).map((n) => 'c:' + n)];
      if (names.some((n) => !(n in s.versions))) return resolve(json({ error: 'not_found', message: 'no such thing' }, 404));
      const now = () => Object.fromEntries(names.map((n) => [n, s.versions[n]]));
      if (q.cursor === undefined) return resolve(json({ changes: [], cursor: JSON.stringify(now()), next_watch: 0 }));
      const before = JSON.parse(q.cursor), types = { ch: 'channel', d: 'device', v: 'var', c: 'command' };
      const wait = { reject, check() {
        const changed = names.filter((n) => before[n] !== s.versions[n]);
        if (changed.length === 0) return;
        s.waits = s.waits.filter((w) => w !== wait);
        resolve(json({ cursor: JSON.stringify(now()), next_watch: s.next, changes: changed.map((n) => { const [k, name] = n.split(':'); return k === 'c' ? { type: 'command', id: name } : { type: types[k], name }; }) }));
      } };
      s.waits.push(wait);
      return wait.check();
    }
    const m = /^\/(channels|devices|vars)\/([^/]+)(\/.*)?$/.exec(raw);
    m[2] = decodeURIComponent(m[2]);
    const key = { channels: 'ch:', devices: 'd:', vars: 'v:' }[m[1]] + m[2], v = s.versions[key];
    if (v === undefined) return resolve(json({ error: 'not_found', message: `no such ${m[1]}` }, 404));
    if (m[3] === '/latest') return resolve(json({ record: { time: 't' + v, values: { n: v } } }));
    if (m[3] === '/records') return resolve(json({ records: [{ values: { n: q.cursor ? 1 : 2 } }], next_cursor: q.cursor ? null : 'p2' }));
    if (m[3] === '/state') return resolve(json({ device: m[2], reported: { v }, reported_version: v }));
    if (m[3] === '/commands') return resolve(json({ commands: [{ id: '7', device: m[2], name: 'beep', status: 'queued', needs_result: true, args: {} }] }, 201));
    if (m[3] === '/commands/7') return resolve(json({ command: { id: '7', device: m[2], name: 'beep', status: s.versions['c:7'], result: { beeped: true }, finished: 'now' } }));
    if (m[1] === 'vars' && !m[3]) return resolve(json({ name: m[2], value: v, version: v }));
    return resolve(json({}));
  });
  const app = new App({ url: 'https://example.test/v1/w/0000000000000000', fetch, clock, random: () => 0, ...options });
  const errors = [];
  app.onError((e) => errors.push(e));
  return { s, app, clock, errors };
}
const watches = (s) => s.requests.filter((r) => r.path === '/watch');

test('everything followed is in one wait; now, then each change', async () => {
  const { s, app, errors } = setup({ key: 'ak_1' });
  const got = [];
  app.onRecord('room', (r) => got.push('room ' + r.values.n));
  app.onState('lamp', (x) => got.push('lamp ' + x.reported.v));
  app.onVariable('mode', (v) => got.push('mode ' + v));
  await settle();
  assert.deepEqual(got.sort(), ['lamp 1', 'mode 1', 'room 1']);
  assert.equal(watches(s).length, 2, 'the cursor of now, then one wait');
  assert.deepEqual([watches(s)[1].q.channels, watches(s)[1].q.devices, watches(s)[1].q.vars, watches(s)[1].q.wait], ['room', 'lamp', 'mode', '25']);
  assert.equal(s.requests[0].headers.Authorization, 'Bearer ak_1');
  assert.equal(s.requests[0].headers['Content-Type'], undefined);
  const before = s.requests.length;
  s.bump('d:lamp');
  await settle();
  assert.deepEqual(got.slice(3), ['lamp 2']);
  assert.equal(s.requests.length, before + 2, 'reads only what changed, and waits again');
  assert.equal(s.waits.length, 1);
  app.close();
  await settle();
  assert.equal(s.waits.length, 0, 'closed: nothing waits');
  assert.deepEqual(errors, []);
});

test('following more, and stopping, while it waits', async () => {
  const { s, app } = setup();
  const got = [];
  app.onRecord('room', (r) => got.push('a' + r.values.n));
  await settle();
  const stop = app.onRecord('room', (r) => got.push('b' + r.values.n));
  await settle();
  assert.deepEqual(got, ['a1', 'b1'], 'the second listener is told what is known');
  assert.equal(watches(s).length, 2, 'the same thing: no new request');
  const lamp = app.onState('lamp', () => got.push('lamp'));
  s.bump('ch:room'); // at the same time
  await settle();
  assert.deepEqual(got.slice(2).sort(), ['a2', 'b2', 'lamp'], 'nothing missed, nothing told twice');
  stop();
  lamp();
  await settle();
  assert.equal(s.waits.length, 1);
  assert.equal(watches(s).at(-1).q.devices, undefined, 'what nobody follows is not asked for');
  s.bump('ch:room');
  await settle();
  assert.equal(got.at(-1), 'a3');
  app.close();
});

test('a lost connection: again after a while, and no change is missed', async () => {
  const { s, app, clock, errors } = setup();
  const got = [];
  app.onRecord('room', (r) => got.push(r.values.n));
  await settle();
  s.fail = () => 'lost';
  s.waits.pop().reject(new TypeError('lost'));
  await settle();
  assert.equal(errors.length, 0, 'one failure is not told');
  s.bump('ch:room');
  await clock.pass(1000);
  assert.equal(errors.length, 1, 'the second is');
  s.fail = null;
  const n = s.requests.length;
  await clock.pass(1999);
  assert.equal(s.requests.length, n, 'slower the second time');
  await clock.pass(1);
  assert.deepEqual(got, [1, 2]);
  app.close();
});

test('a wrong name is told to who follows it; the rest goes on', async () => {
  const { s, app, errors } = setup();
  const got = [], wrong = [];
  app.onRecord('room', (r) => got.push(r.values.n));
  app.onRecord('rooom', () => got.push('?'), (e) => wrong.push(e));
  await settle();
  assert.deepEqual(got, [1]);
  assert.match(wrong[0].message, /channel rooom: no such channels/);
  assert.equal(wrong[0].status, 404);
  assert.deepEqual(errors, []);
  s.bump('ch:room');
  await settle();
  assert.deepEqual(got, [1, 2]);
  app.close();
});

test('the pace of the server is followed when it takes no waits', async () => {
  const { s, app, clock } = setup();
  app.onRecord('room', () => {});
  await settle();
  s.next = 30;
  s.bump('ch:room');
  await settle();
  const n = watches(s).length;
  await clock.pass(29_999);
  assert.equal(watches(s).length, n);
  await clock.pass(1);
  assert.equal(watches(s).length, n + 1);
  app.close();
});

test('a command and its result', async () => {
  const { s, app } = setup();
  const c = await app.command('lamp', 'beep', { ms: 100 }, { expiresS: 60 });
  const sent = s.requests[0];
  assert.deepEqual([sent.method, sent.path, sent.body], ['POST', '/devices/lamp/commands', { name: 'beep', args: { ms: 100 }, expires_s: 60 }]);
  assert.ok(sent.headers['Idempotency-Key'].length >= 20);
  const done = c.finished();
  await settle();
  s.bump('c:7', 'delivered');
  await settle();
  assert.equal(c.status, 'delivered');
  s.bump('c:7', 'done');
  assert.equal(await done, c);
  assert.deepEqual([c.status, c.result], ['done', { beeped: true }]);
  await settle();
  assert.equal(s.waits.length, 0, 'nothing left to follow: no wait');
  const again = await app.command('lamp', 'beep');
  s.versions['c:7'] = 'queued';
  const never = again.finished();
  await settle();
  app.close();
  await assert.rejects(never, /closed/);
});

test('sending again after a lost answer uses the same key; a refusal is not repeated', async () => {
  const { s, app, clock } = setup();
  let lose = 2;
  s.fail = (path) => (path === '/channels/room' && lose-- > 0 ? 'lost' : null);
  const sent = app.send('room', { n: 1 });
  await clock.pass(3000);
  await sent;
  const keys = s.requests.map((r) => r.headers['Idempotency-Key']);
  assert.equal(keys.length, 3);
  assert.equal(new Set(keys).size, 1);
  s.requests.length = 0;
  await assert.rejects(app.latest('nothing'), (e) => e.status === 404 && e.code === 'not_found');
  assert.equal(s.requests.length, 1);
});

test('names in paths, dates in queries, and pages', async () => {
  const { s, app } = setup();
  s.versions['ch:a/b'] = 1;
  const all = [];
  for await (const r of app.allRecords('a/b', { from: new Date(0) })) all.push(r.values.n);
  assert.deepEqual(all, [2, 1]);
  assert.deepEqual(s.requests.map((r) => r.q), [{ limit: '100', from: '1970-01-01T00:00:00.000Z' }, { limit: '100', from: '1970-01-01T00:00:00.000Z', cursor: 'p2' }]);
  await assert.rejects(app.latest(''), TypeError);
  assert.throws(() => new App({ url: 'https://iot.sandbox-kit.com/w/abc' }), /v1\/w/);
});

test('a hidden page does not wait; seen again, it reads what changed', async () => {
  const listeners = new Set();
  globalThis.document = { hidden: false, addEventListener: (_, f) => listeners.add(f), removeEventListener: (_, f) => listeners.delete(f) };
  try {
    const { s, app } = setup();
    const got = [];
    app.onRecord('room', (r) => got.push(r.values.n));
    await settle();
    document.hidden = true;
    for (const f of listeners) f();
    await settle();
    assert.equal(s.waits.length, 0);
    s.bump('ch:room');
    await settle();
    assert.deepEqual(got, [1]);
    document.hidden = false;
    for (const f of listeners) f();
    await settle();
    assert.deepEqual(got, [1, 2]);
    app.close();
    assert.equal(listeners.size, 0);
  } finally { delete globalThis.document; }
});

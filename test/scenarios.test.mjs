// Plays the scenarios shared by every client library (test/scenarios/iot.json) in virtual time.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Device } from '../dist/iot/index.js';

const file = JSON.parse(readFileSync(new URL('scenarios/iot.json', import.meta.url), 'utf8'));

class VirtualClock {
  time = 1_000_000;
  timers = new Map();
  last = 0;
  now() { return this.time; }
  setTimeout(run, ms) { this.timers.set(++this.last, { at: this.time + ms, run }); return this.last; }
  clearTimeout(id) { this.timers.delete(id); }
}
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

/** Every value of `part` is in `whole` (lists: item by item, and the same length). */
function contains(whole, part, at) {
  if (Array.isArray(part)) {
    assert.ok(Array.isArray(whole) && whole.length === part.length, `${at}: expected ${JSON.stringify(part)}, got ${JSON.stringify(whole)}`);
    part.forEach((p, i) => contains(whole[i], p, `${at}[${i}]`));
  } else if (part !== null && typeof part === 'object') {
    assert.ok(whole !== null && typeof whole === 'object', `${at}: expected ${JSON.stringify(part)}, got ${JSON.stringify(whole)}`);
    for (const k of Object.keys(part)) contains(whole[k], part[k], `${at}.${k}`);
  } else assert.deepEqual(whole, part, at);
}

async function play(scenario) {
  const clock = new VirtualClock();
  const requests = [], events = [], keys = new Map(), bodies = new Map();
  let flight = null, stored = null;
  const fetch = (url, init) => new Promise((resolve, reject) => {
    assert.equal(flight, null, 'two requests at once');
    flight = { path: new URL(url).pathname.replace(/^\/v1\/w\/[^/]+/, ''), init, resolve, reject, cut: false };
    const mine = flight;
    requests.push(mine);
    init.signal.addEventListener('abort', () => { mine.cut = true; if (flight === mine) flight = null; reject(new Error('aborted')); });
  });
  const o = scenario.device ?? {};
  const device = new Device({
    url: 'https://example.test/v1/w/0000000000000000', hardwareId: 'aa:01', hardware: 'test', firmwareVersion: '1.0.0',
    provisioningToken: o.provisioning_token, maxRecords: o.max_records, fetch, clock, random: () => 0,
    store: { load: () => stored, save: (t) => { stored = t; } },
  });
  device.on('hello', (name) => events.push({ event: 'hello', name }));
  device.on('command', (c) => events.push({ event: 'command', id: c.id, name: c.name }));
  device.on('desired', (value, version) => events.push({ event: 'desired', value, version }));
  device.on('config', (value, version) => events.push({ event: 'config', value, version }));
  device.on('deviceToken', (token) => events.push({ event: 'device_token', token }));
  device.on('dropped', (count, reason) => events.push({ event: 'dropped', count, reason }));
  device.on('error', (e) => events.push({ event: 'error', code: e.code }));
  let seen = 0;
  const pass = async (ms) => {
    const end = clock.time + ms;
    await settle();
    for (;;) {
      const due = [...clock.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      clock.timers.delete(due[0]);
      clock.time = Math.max(clock.time, due[1].at);
      due[1].run();
      await settle();
    }
    clock.time = end;
  };
  for (const [i, s] of scenario.steps.entries()) {
    const at = `step ${i + 1} ${JSON.stringify(s)}`;
    if (s.call) {
      if (s.call === 'start') device.start();
      else if (s.call === 'send') device.send(s.channel, s.record);
      else if (s.call === 'report') device.report(s.state);
      else if (s.call === 'result') device.result(s.id, s.status, s.result);
      else assert.fail(at);
      await settle();
    } else if (s.request) {
      await pass(0);
      assert.equal(requests.length, seen + 1, `${at}: a request must be on its way`);
      const r = requests[seen++], body = JSON.parse(r.init.body), key = r.init.headers['Idempotency-Key'] ?? null;
      assert.equal(r.path, s.request, at);
      if (s.body) contains(body, s.body, at);
      for (const k of s.without ?? []) assert.ok(!(k in body), `${at}: has ${k}`);
      if ('auth' in s) assert.equal(r.init.headers.Authorization ?? null, s.auth === null ? null : `Bearer ${s.auth}`, at);
      if (s.key === null) assert.equal(key, null, at);
      else if (s.key) {
        assert.ok(key, `${at}: no key`);
        if (keys.has(s.key)) assert.equal(key, keys.get(s.key), `${at}: the same key`);
        else { assert.ok(![...keys.values()].includes(key), `${at}: a new key`); keys.set(s.key, key); bodies.set(s.key, body); }
      }
      if (s.body_same_as) assert.deepEqual({ ...body, have: 0 }, { ...bodies.get(s.body_same_as), have: 0 }, at);
    } else if (s.answer) {
      const r = flight;
      assert.ok(r, `${at}: nothing to answer`);
      flight = null;
      const fill = s.answer !== 200 ? {} : r.path === '/hello' ? file.hello_ok : file.sync_ok;
      r.resolve(new Response(JSON.stringify({ ...fill, ...s.body }), { status: s.answer, headers: s.headers }));
      await settle();
    } else if (s.lost) {
      const r = flight;
      flight = null;
      r.reject(new TypeError('connection lost'));
      await settle();
    } else if (s.cut) {
      await pass(0);
      assert.ok(requests[seen - 1].cut, `${at}: the request must be given up`);
    } else if ('quiet' in s) {
      await pass(s.quiet);
      assert.equal(requests.length, seen, `${at}: an unexpected request ${requests[seen]?.path} ${requests[seen]?.init.body}`);
    } else if ('pass' in s) await pass(s.pass);
    else if (s.event) {
      const n = events.findIndex((e) => e.event === s.event);
      assert.ok(n >= 0, `${at}: not told`);
      contains(events.splice(n, 1)[0], s, at);
    } else if (s.no_event) assert.ok(!events.some((e) => e.event === s.no_event), `${at}: told ${JSON.stringify(events)}`);
    else if ('store' in s) assert.equal(stored, s.store, at);
    else assert.fail(`unknown ${at}`);
  }
}

for (const s of file.scenarios) test(s.name, () => play(s));

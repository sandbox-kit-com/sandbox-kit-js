// Gateway: a device that carries others. The last test is against a real server (see live.test.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Device, Gateway } from '../dist/iot/index.js';

const EPOCH = 1_800_000_000_000;

test('children go up and are told what comes down', async (t) => {
  let now = 0;
  const sent = [], answers = [];
  const clock = { now: () => now, setTimeout: () => null, clearTimeout: () => {} };
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith('/hello')) return Response.json({ device: 'gw', authentication: 'token', temporary_token: 't', epoch_ms: EPOCH, next_sync: 60 });
    sent.push(body);
    return Response.json({ epoch_ms: EPOCH, next_sync: 60, ...answers.shift() });
  };
  const device = new Device({ url: 'https://x.example/v1/w/w1', hardwareId: 'gw-1', fetch, clock, random: () => 0 });
  const gateway = new Gateway(device), child = gateway.child('a1', 'thermo');
  assert.equal(gateway.child('a1'), child);
  const errors = [], states = [], beeps = [];
  child.on('error', (e) => errors.push(e.code)).on('desired', (v) => states.push(v)).onCommand('beep', (c) => { beeps.push(c.id); });
  await device.hello();
  child.send('cold', { t: 4 });
  now = 900;
  const commands = [{ id: '7', name: 'beep', args: {} }];
  answers.push({ children: { a1: { device: 'thermo-a1', desired: { value: { led: 'on' }, version: 3 }, commands, last_command: 7 } } });
  await device.sync();
  assert.deepEqual(sent[0].children, { a1: { records: { cold: [{ t: 4, time: EPOCH }] }, hardware: 'thermo' } });
  assert.deepEqual([child.name, states, beeps], ['thermo-a1', [{ led: 'on' }], ['7']]);
  // The result goes up, and the same command handed over again is not run again.
  await new Promise((r) => setTimeout(r));
  answers.push({ children: { a1: { device: 'thermo-a1', commands, last_command: 7 } } });
  await device.sync();
  assert.deepEqual(sent[1].children.a1, { results: [{ id: '7', status: 'done', result: {} }], hardware: 'thermo', have: { desired: 3, commands: 7 } });
  assert.equal(beeps.length, 1);
  // Not heard for a minute: not named any more, so that it goes offline.
  now += 61_000;
  await device.sync();
  assert.equal(sent[2].children, undefined);
  child.heard();
  now += 120_000; // the next sync came late: still named once
  await device.sync();
  assert.deepEqual(sent[3].children, { a1: { hardware: 'thermo', have: { desired: 3, commands: 7 } } });
  await device.sync();
  assert.equal(sent[4].children, undefined);
  answers.push({ children: { a1: { error: 'conflict', message: 'it says hello itself' } } });
  child.log('hi');
  await device.sync();
  assert.deepEqual(errors, ['conflict']);
});

test('a real server: two children behind a gateway', { skip: !process.env.SANDBOX_KIT_URL || !process.env.SANDBOX_KIT_CONSOLE }, async (t) => {
  const url = process.env.SANDBOX_KIT_URL, id = 'gw' + Date.now();
  const call = async (method, path, body) => {
    const r = await fetch(path.startsWith('/channels') ? url + path : url.replace('/v1/w/', '/_console/w/') + path, { method, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'test' }, body: body && JSON.stringify(body) });
    const j = await r.json();
    assert.ok(r.ok, `${method} ${path}: ${JSON.stringify(j)}`);
    return j;
  };
  const until = async (what, check) => {
    for (const end = Date.now() + 15000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (await check()) return;
    assert.fail(`not in time: ${what}`);
  };
  const device = new Device({ url, hardwareId: id, hardware: 'node' }), gateway = new Gateway(device), errors = [];
  device.on('error', (e) => errors.push(e.code ?? e.message));
  t.after(() => device.stop());
  await device.hello();
  await call('POST', '/profiles', { name: id });
  await call('POST', `/profiles/${id}/provisioning`, { communication: 'gateway' });
  await call('POST', `/devices/${device.name}`, { profile: id });
  const one = gateway.child(id + '-1', 'thermo'), two = gateway.child(id + '-2', 'thermo');
  one.onCommand('beep', (c) => ({ beeped: c.args.ms }));
  two.on('desired', (v) => { if (v.led) two.report({ led: v.led }); });
  for (const n of [0, 1]) { one.send('room', { n }); two.send('room', { n: n + 10 }); }
  device.active();
  device.start();
  await until('names', () => one.name && two.name);
  await until('waiting', () => device.phase === 'waiting');
  await call('POST', `/devices/${one.name}/commands`, { name: 'beep', args: { ms: 100 } });
  await until('the result', async () => (await call('GET', `/devices/${one.name}/commands`)).commands[0].result?.beeped === 100);
  await call('POST', `/devices/${two.name}/state`, { desired: { led: 'on' } });
  one.log('hi');
  await until('the state', async () => (await call('GET', `/devices/${two.name}`)).state.reported.led === 'on');
  assert.equal((await call('GET', `/channels/room/records?device=${two.name}`)).records.length, 2);
  assert.deepEqual(errors, []);
});

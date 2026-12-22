// Against a real server, when SANDBOX_KIT_URL names a workspace with a channel "room":
//   SANDBOX_KIT_URL=https://iot.sandbox-kit.com/v1/w/<ID> npm test
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Device } from '../dist/iot/index.js';

const url = process.env.SANDBOX_KIT_URL;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, check, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await check()) return;
  assert.fail(`not in ${ms} ms: ${what}`);
};
const api = async (method, path, body, token) => {
  const r = await fetch(url + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
  const j = await r.json();
  assert.ok(r.ok, `${method} ${path}: ${JSON.stringify(j)}`);
  return j;
};

test('a real server: send, desired, commands, a lost answer', { skip: !url }, async (t) => {
  const id = 'live-' + Date.now();
  // Loses the answer of the next request that matches, after the server has handled it.
  let lose = null, lost = 0;
  const flaky = async (u, init) => {
    const r = await fetch(u, init);
    if (lose?.(u, init)) { lose = null; lost++; await r.text(); throw new TypeError('lost'); }
    return r;
  };
  const device = new Device({ url, hardwareId: id, hardware: 'node', fetch: flaky });
  const errors = [], beeps = [];
  device.on('error', (e) => errors.push(e.code ?? e.message));
  device.on('desired', (v) => { if (v.led) device.report({ led: v.led }); });
  device.onCommand('beep', (c) => { beeps.push(c.id); return { beeped: c.args.ms }; });
  if (process.env.VERBOSE) for (const e of ['request', 'response']) device.on(e, (...a) => console.log(new Date().toISOString().slice(17), e, JSON.stringify(a).slice(0, 300)));
  t.after(() => device.stop()); // also after a failure: a running device keeps Node.js alive
  device.start();
  await until('hello', () => device.name);
  // Another program operates the device: it needs a token of its own.
  const other = await api('POST', '/hello', { hardware_id: id + '-remote' });

  lose = (u, init) => u.endsWith('/sync') && init.body.includes('records');
  device.send('room', { temperature: 21.5 });
  await until('sent again', () => lost === 1 && !device.batch);
  const records = (await api('GET', `/channels/room/records?device=${device.name}`)).records;
  assert.equal(records.length, 1, 'taken once');

  await api('POST', `/devices/${device.name}/state/set`, { led: 'on' }, other.temporary_token);
  await device.sync();
  await until('reported', async () => (await api('GET', `/devices/${device.name}/state`, undefined, other.temporary_token)).reported?.led === 'on');

  await until('waiting', () => device.phase === 'waiting');
  await sleep(300);
  lose = (u) => u.endsWith('/sync');
  const { commands: [c] } = await api('POST', `/devices/${device.name}/commands`, { name: 'beep', args: { ms: 100 } }, other.temporary_token);
  await until('done', async () => (await api('GET', `/devices/${device.name}/commands/${c.id}`, undefined, other.temporary_token)).command.status === 'done');
  assert.equal(lost, 2);
  assert.deepEqual(beeps, [c.id], 'ran once');
  assert.deepEqual(errors, ['network', 'network']);
  device.stop();
  assert.equal(device.running, false);
});

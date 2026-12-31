// Against a real server, when SANDBOX_KIT_URL names a workspace with a channel "room":
//   SANDBOX_KIT_URL=https://iot.sandbox-kit.com/v1/w/<ID> npm test
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { App, createPrivateKey, Device, loadPrivateKey } from '../dist/iot/index.js';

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

test('a real server: an app follows, operates and gets the result', { skip: !url || !process.env.SANDBOX_KIT_KEY }, async (t) => {
  const device = new Device({ url, hardwareId: 'live-app-' + Date.now(), hardware: 'node' });
  device.on('desired', (v) => { if (v.led) device.report({ led: v.led }); });
  device.onCommand('beep', (c) => ({ beeped: c.args.ms }));
  device.onCommand('break', () => { throw new Error('no buzzer'); });
  const app = new App({ url, key: process.env.SANDBOX_KIT_KEY });
  t.after(() => { device.stop(); app.close(); });
  device.start();
  await until('hello', () => device.name);

  const leds = [], temperatures = [], modes = [], errors = [];
  app.onError((e) => errors.push(e.message));
  app.onState(device.name, (s) => leds.push(s.reported.led));
  app.onRecord('room', (r) => { if (r) temperatures.push(r.values.temperature); });
  app.onVariable('mode', (v) => modes.push(v));
  await until('the state of now', () => leds.length === 1);

  const temperature = Math.round(Math.random() * 1e6) / 1e4;
  device.send('room', { temperature });
  await until('the record', () => temperatures.includes(temperature));
  const mode = 'm' + Date.now();
  await app.setVariable('mode', mode);
  await until('the variable', () => modes.includes(mode));
  await app.setDesired(device.name, { led: 'on' });
  await until('the LED', () => leds.at(-1) === 'on', 70000);
  const done = await (await app.command(device.name, 'beep', { ms: 100 })).finished({ timeoutMs: 70000 });
  assert.deepEqual([done.status, done.result], ['done', { beeped: 100 }]);
  const failed = await (await app.command(device.name, 'break')).finished({ timeoutMs: 70000 });
  assert.deepEqual([failed.status, failed.result], ['failed', { message: 'no buzzer' }]);
  let n = 0;
  for await (const r of app.allRecords('room', { device: device.name, limit: 1 })) n += r.values.temperature === temperature ? 1 : 0;
  assert.equal(n, 1);
  assert.deepEqual(errors, []);
});

test('a real server: files of a device and of an app', { skip: !url || !process.env.SANDBOX_KIT_KEY }, async (t) => {
  const folder = 'live-files-' + Date.now();
  const device = new Device({ url, hardwareId: folder, hardware: 'node' }), app = new App({ url, key: process.env.SANDBOX_KIT_KEY });
  t.after(() => { device.stop(); app.close(); });
  device.start();
  await until('waiting', () => device.phase !== 'hello' && device.name);
  const photo = new Uint8Array(200000).map((_, i) => i * 7 + i / 251);
  for (const [who, files] of [['device', device.files], ['app', app.files]]) {
    const name = `${folder}/${who}.jpg`, bytes = async (blob) => new Uint8Array(await blob.arrayBuffer());
    const put = await files.put(name, photo, { meta: { by: who, place: '店😀' } });
    assert.deepEqual([put.name, put.version, put.type, put.size, put.meta], [name, 1, 'image/jpeg', 200000, { by: who, place: '店😀' }]);
    assert.equal((await files.put(name, '二つ目', { type: 'text/plain' })).version, 2);
    assert.equal(await (await files.get(name)).text(), '二つ目');
    assert.deepEqual(await bytes(await files.get(name, { version: 1 })), photo);
    assert.equal((await files.info(name)).size, 9);
    assert.deepEqual((await files.list({ prefix: folder + '/', limit: 10 })).files.map((f) => f.name), [name]);
    await assert.rejects(files.put(name, new Uint8Array(262145)), (e) => e.status === 413 && e.code === 'too_large');
    await files.delete(name);
    await assert.rejects(files.get(name), (e) => e.status === 404);
  }
});

// Pairing is a press on the screen: SANDBOX_KIT_CONSOLE=1 lets the test do it (a workspace without a password).
test('a real server: a device signs hello with its key', { skip: !url || !process.env.SANDBOX_KIT_CONSOLE }, async (t) => {
  const screen = async (method, path, body) => {
    const r = await fetch(url.replace('/v1/w/', '/_console/w/') + path, { method, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'test' }, body: body && JSON.stringify(body) });
    const j = await r.json();
    assert.ok(r.ok, `${method} ${path}: ${JSON.stringify(j)}`);
    return j;
  };
  const errors = [], all = [];
  const make = async (hardwareId, more = {}, pem = undefined) => {
    const device = new Device({ url, hardwareId, hardware: 'node', key: await loadPrivateKey(pem ?? await createPrivateKey()), ...more });
    device.on('error', (e) => errors.push(e.code ?? e.message));
    t.after(() => device.stop());
    all.push(device);
    return device;
  };
  // Pairing: identified only, until somebody attaches authentication on the screen.
  const pem = await createPrivateKey(), id = 'live-key-' + Date.now();
  const device = await make(id, {}, pem);
  device.start();
  await until('hello', () => device.name);
  assert.equal(device.authentication, 'none');
  await screen('POST', `/devices/${device.name}/authenticate`);
  await device.sync();
  assert.equal(device.authentication, 'key');
  device.send('room', { temperature: 20 });
  await until('sent', () => !device.hasUploads());
  // Restarted with the same private key, and with a clock that is a day behind.
  device.stop();
  const real = { now: () => Date.now() - 86_400_000, setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (x) => clearTimeout(x) };
  const again = await make(id, { clock: real }, pem);
  await again.hello();
  assert.deepEqual([again.name, again.authentication], [device.name, 'key']);
  // With a certificate: asked for once, shown after that; revoked, the key opens the way to another.
  const kept = [], store = { load: () => kept.at(-1) ?? null, save: (c) => kept.push(c) };
  const certified = await make(id, { certificate: store }, pem);
  await certified.hello();
  assert.equal(kept.length, 1);
  assert.match(kept[0], /BEGIN CERTIFICATE-/);
  certified.sayHelloAgain();
  await certified.hello();
  assert.deepEqual([kept.length, certified.shown, certified.authentication], [1, true, 'key']);
  const listed = (await screen('GET', '/certificates')).certificates.filter((c) => c.kind === 'certificate' && c.device === device.name);
  assert.equal(listed.length, 1);
  await screen('POST', `/certificates/${listed[0].fingerprint}/revoke`, {});
  const third = await make(id, { certificate: store }, pem);
  await third.hello();
  assert.deepEqual([kept.length, third.shown, third.authentication], [2, false, 'key']);
  // Somebody else with the same hardware ID and another key is not taken for it.
  await assert.rejects((await make(id)).hello(), (e) => e.status === 401);
  // Provisioning with a key: authenticated at once.
  const profile = 'live-' + Date.now();
  await screen('POST', '/profiles', { name: profile });
  const made = (await screen('POST', `/profiles/${profile}/provisioning`, { provisioning: true })).profile;
  const token = made.provisioning_token;
  const fresh = await make(id + '-p', { provisioningToken: token });
  fresh.start();
  await until('provisioned', () => fresh.authentication === 'key');
  assert.deepEqual(errors.filter((e) => e !== 'authentication_required' && e !== 'token_expired').length <= 1, true, errors.join());
});

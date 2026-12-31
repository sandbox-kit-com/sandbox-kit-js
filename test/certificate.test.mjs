// The certificate of a device's key, against a small server in memory.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPrivateKey, Device, loadPrivateKey } from '../dist/iot/index.js';

// Made for this test: good from 2026-01-01 to 2027-01-01.
const PEM = `-----BEGIN CERTIFICATE-----
MIIBdDCCARmgAwIBAgIUb8gk8m1jnN+yJO7P1m9krxoY63QwCgYIKoZIzj0EAwIw
DzENMAsGA1UEAwwEbGFtcDAeFw0yNjAxMDEwMDAwMDBaFw0yNzAxMDEwMDAwMDBa
MA8xDTALBgNVBAMMBGxhbXAwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQG+Qei
Psw9Ir4W/tcHddhsq4JmuTA/nXa3dvu5iORm7CI2dwXlUSZMCVvfsJRrPFix8/C7
oEhUdAOeAbSyyBnWo1MwUTAdBgNVHQ4EFgQUzd2vKRJ0qOtlTJX6xuxEUFtWXZ0w
HwYDVR0jBBgwFoAUzd2vKRJ0qOtlTJX6xuxEUFtWXZ0wDwYDVR0TAQH/BAUwAwEB
/zAKBggqhkjOPQQDAgNJADBGAiEAtVBYz9tqTHzFW4rTQ18NLE1VSJgQK/AiHJNk
+23pXQcCIQDqv3NhmqVx0UOYHa9TkqDuGBgG6xJs+FoLqR7jzAvytA==
-----END CERTIFICATE-----
`;
const FINGERPRINT = '1124f0f0bc1ca356efa5e75a6994ef0c6cb0f3d252e41f9c591c1d7f2b2249fa';

/** One hello at `day`, with `kept` in the store. */
async function hello(day, { kept = null, refuse = null, authentication = 'key', save } = {}) {
  const now = Date.parse(day), shown = [], asked = [], errors = [], saved = [];
  const json = (body, status = 200) => new Response(JSON.stringify({ ok: status < 400, epoch_ms: now, ...body }), { status });
  const fetch = async (u, init) => {
    const path = new URL(u).pathname;
    if (path === '/v1/time') return json({});
    if (path.endsWith('/hello')) {
      const by = Object.keys(init.headers).find((h) => /^X-Device-/.test(h));
      shown.push([by, init.headers[by]]);
      if (refuse && by === 'X-Device-Cert') return json({ error: 'bad_signature', message: refuse }, 401);
      return json({ temporary_token: 'tt_1', device: 'lamp', authentication, expires: new Date(now + 3600_000).toISOString(), next_sync: 60 });
    }
    asked.push([path, init.headers.Authorization, JSON.parse(init.body).csr]);
    return json({ certificate: PEM }, 201);
  };
  const device = new Device({
    url: 'https://iot.example/v1/w/ws1', hardwareId: 'lamp-1', fetch, key: await loadPrivateKey(await createPrivateKey()),
    certificate: { load: () => kept, save: save ?? ((c) => saved.push(c)) },
  });
  device.on('error', (e) => errors.push(e.message));
  await device.hello();
  const first = shown.splice(0);
  device.sayHelloAgain();
  await device.hello();
  device.stop();
  return { first: first.map((s) => s[0]), then: shown, asked, errors, saved };
}

test('authenticated by the key, it gets a certificate and shows it', async () => {
  const r = await hello('2026-02-01');
  assert.deepEqual(r.first, ['X-Device-Key']);
  assert.deepEqual(r.then, [['X-Device-Cert', FINGERPRINT]]);
  assert.equal(r.asked.length, 1);
  assert.deepEqual(r.asked[0].slice(0, 2), ['/v1/w/ws1/device/certificate', 'Bearer tt_1']);
  assert.match(r.asked[0][2], /^-----BEGIN CERTIFICATE REQUEST-----\n/);
  assert.deepEqual([r.saved, r.errors], [[PEM], []]);
});

test('identified only: nothing to certify yet', async () => {
  const r = await hello('2026-02-01', { authentication: 'none' });
  assert.deepEqual([r.asked, r.saved, r.errors], [[], [], []]);
});

test('kept: shown until two thirds of its time, then the next is asked for', async () => {
  const early = await hello('2026-08-01', { kept: PEM }), late = await hello('2026-09-15', { kept: PEM });
  assert.deepEqual([early.first, early.asked.length], [['X-Device-Cert'], 0]);
  assert.deepEqual([late.first, late.asked.length > 0], [['X-Device-Cert'], true]);
});

test('ended, revoked or unreadable: the key as before, and another certificate', async () => {
  const ended = await hello('2027-02-01', { kept: PEM });
  assert.deepEqual([ended.first, ended.asked.length > 0, ended.errors], [['X-Device-Key'], true, []]);
  const revoked = await hello('2026-02-01', { kept: PEM, refuse: 'the certificate or key is revoked' });
  assert.deepEqual([revoked.first, revoked.saved.length > 0, revoked.errors], [['X-Device-Cert', 'X-Device-Key'], true, []]);
  const cut = await hello('2026-02-01', { kept: PEM.slice(0, 200) });
  assert.deepEqual([cut.first, cut.saved, cut.errors], [['X-Device-Key'], [PEM], []]);
});

test('no room to keep it: told, and used until the end', async () => {
  const r = await hello('2026-02-01', { save: () => { throw new Error('full'); } });
  assert.deepEqual([r.errors, r.then[0][0], r.asked.length], [['full'], 'X-Device-Cert', 1]);
});

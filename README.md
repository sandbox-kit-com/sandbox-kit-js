# sandbox-kit (JavaScript)

[日本語](README.ja.md)

Client library for [Sandbox Kit](https://sandbox-kit.com/): a place to try and learn cloud services, free and with no sign-up. It runs in browsers and in Node.js (20 or later), and has no dependencies.

Now in it: **`sandbox-kit/iot`** for [IoT Sandbox Kit](https://iot.sandbox-kit.com/): `Device`, a device, and `App`, a program that works with devices. The virtual devices on its management screen run on this library, so what you see there is what your program does.

> Version 0.x: names may still change. Sandbox Kit promises nothing about storage or availability; do not use it for work.
>
> Send only what anybody may see. No real names, addresses or contact details, and no photos you took (they may carry the place they were taken): use made-up data. See [what to put in, and what not](https://sandbox-kit.com/guide/#data).

## Try it

1. Create a workspace at [iot.sandbox-kit.com](https://iot.sandbox-kit.com/), and a channel `room`.
2. `npm install sandbox-kit`
3. Run this with your workspace's ID:

```js
import { Device } from 'sandbox-kit/iot';

const device = new Device({
  url: 'https://iot.sandbox-kit.com/v1/w/<ID>',
  hardwareId: 'my-first-lamp', // the same after a restart
  hardware: 'node',
});

device.on('hello', (name) => console.log('I am', name));
device.on('desired', (state) => {          // the state asked for on the screen
  console.log('LED', state.led);
  device.report({ led: state.led });       // tell what it became
});
device.onCommand('beep', (command) => {    // what it returns is the command's result
  console.log('beep', command.args);
  return { beeped: true };
});
device.on('error', (e) => console.error(e.message));

device.start();
setInterval(() => device.send('room', { temperature: 20 + Math.random() * 5 }), 10_000);
```

Without a build tool, load one file; it defines `SandboxKit`:

```html
<script src="sandbox-kit-iot.js"></script> <!-- dist/sandbox-kit-iot.js -->
<script>const device = new SandboxKit.Device({ /* … */ });</script>
```

## What it does for you

| It takes care of | Why |
|---|---|
| Saying hello, and again when the temporary token ends | Temporary tokens are short-lived on purpose; no record is lost over it |
| The pace of syncing | The server decides it (`next_sync`), and can slow every device down when busy |
| Waiting while someone operates the device | Instructions then arrive at once. `send()` and `report()` cut the wait short |
| Sending again after a lost answer | The same key goes with it: records are not doubled, and a command neither gets lost nor runs twice |
| Measured times | Records carry the time of `send()` in the server's clock, also when they were kept offline |
| Keeping the device token | Saved first, then used; that tells the server it was kept |

## Options and methods

| Option | Default | |
|---|---|---|
| `url`, `hardwareId` | | Needed |
| `hardware`, `firmwareVersion`, `info` | | What the device is |
| `deviceToken` | | When the device was registered on the screen |
| `provisioningToken` | | The device gets a token of its own in its first hello |
| `key` | none | Signs hello with a key instead of a token (below) |
| `certificate` | none | Where to keep a certificate of the key: `load()` and `save(pem)` (below) |
| `store` | none | `{ load(), save(token) }`: keeps the device token across restarts |
| `wait` | `true` | Wait for instructions while active |
| `batchMs` | `1000` | Uploads closer together than this go up in one request |
| `maxRecords` | `1000` | Records kept offline; the oldest go first, and `dropped` says so |

| Method | |
|---|---|
| `start()`, `stop()` | Keep syncing, or stop |
| `send(channel, record)` | A record. Add `time` when it was measured earlier |
| `report(state)` | The state it is in now (merged; `null` removes a key) |
| `event(type, data, level)`, `log(message, level)`, `info(values)` | |
| `onCommand(name, handler)` | Or `on('command', …)` with `result(id, status, result)` |
| `firmwareStatus(status, version)`, `trustReached(version)` | Progress of an update; the trust set it connected with |
| `sync()`, `hello()` | Once now, also while stopped |

Events: `desired`, `config`, `command`, `firmware`, `trust`, `hello`, `deviceToken`, `dropped`, `error`, `change`, `request`, `response`.

### Signing hello with a key

A device token is enough for most. With a key the device shows nothing secret at all: it signs its hello, and the server only has the public half.

```js
import { Device, createPrivateKey, loadPrivateKey } from 'sandbox-kit/iot';

const pem = saved ?? await createPrivateKey(); // make it once, and keep it where only the device can read it
const device = new Device({ url, hardwareId: 'my-first-lamp', key: await loadPrivateKey(pem) });
```

The first hello tells the server the public key. Attach authentication on the screen (or give a `provisioningToken`), and from then on only this key opens the device. `deviceKey(pair)` takes a key pair of Web Crypto instead, for example one in IndexedDB that cannot be read out. In a page this needs `https://` or `localhost`.

With `certificate`, the device shows a certificate of the same key: what an authority says about the key, good for a limited time. Once authenticated, it asks the authority of the workspace for one (good for a year), keeps it in the store, and gets the next after two thirds of the time. When the certificate has ended or is revoked, the device says hello with its key as before and gets another; to shut a device out, revoke its key too.

```js
const certificate = { load: () => localStorage.getItem('lamp-crt'), save: (pem) => localStorage.setItem('lamp-crt', pem) };
const device = new Device({ url, hardwareId: 'my-first-lamp', key: await loadPrivateKey(pem), certificate });
```

### Gateways

A device can carry what others say that cannot reach the server themselves, such as BLE or LoRa sensors.

```js
import { Gateway } from 'sandbox-kit/iot';

const gateway = new Gateway(device);
// call it from your radio code
const heard = (address, celsius) => gateway.child(address, 'ble-thermo').send('cold', { temperature: celsius });
```

Each child is a device of its own on the server. `child()` always gives the same object for the same ID, with the `send()`, `report()`, `event()`, `log()`, `on()` and `onCommand()` of a `Device`. Values carry the time they were heard. Call `heard()` when a child is there with nothing to send. A child not heard for a minute is left out, so one that stopped goes offline on the server too. First set the communication of the gateway's profile to "gateway" on the management screen.

## An app: read, follow and operate

The other side: a page or a script of yours that works with the devices.

```js
import { App } from 'sandbox-kit/iot';

const app = new App({ url: 'https://iot.sandbox-kit.com/v1/w/<ID>', key: '<API key>' });

// Now, and each time it changes. However many you follow, the app makes one wait.
app.onRecord('room', (record) => console.log(record?.values.temperature));
app.onState('lamp', (state) => console.log('LED is', state.reported.led));

await app.setDesired('lamp', { led: 'on' });              // how it should be: also after a restart
const command = await app.command('lamp', 'beep');        // once
await command.finished();
console.log(command.status, command.result);              // done { beeped: true }
```

| Method | |
|---|---|
| `latest(channel)`, `records(channel, {from, to, limit})`, `allRecords(channel)`, `rollups(channel, {period, field})` | Read a channel |
| `state(device)`, `variable(name)` | Read a device's state, a shared variable |
| `send(channel, record)`, `setDesired(device, state)`, `setVariable(name, value)` | Write |
| `command(device, name, args)`, `commandAll({tag}, name, args)`, `command.finished()` | Have something done once, and wait for the result |
| `onRecord`, `onState`, `onVariable` | Follow; each returns a function that stops it. Up to 20 things |
| `onError(listener)`, `close()` | |

Reading a channel works without a key unless you closed it; states, commands and variables need an API key (made on the management screen, with only the rights it needs). A command to a device nobody is operating arrives at its next sync, up to a minute later. The app does not wait while its page is hidden, because the server has few places for waits; it reads what it missed when the page is seen again. `examples/panel.html` is a page with a chart, a switch and a button.

## Files

What is larger than a value, such as a finely measured waveform or a picture for a screen. `device.files` uses the device's temporary token, `app.files` the API key.

```js
const file = await device.files.put('pump1/latest.csv', blob);      // a string, Blob, ArrayBuffer or Uint8Array; the same name again makes a new version
const picture = await device.files.get('signage/menu.png');         // a Blob with its type
img.src = URL.createObjectURL(picture);
```

There are `info(name)`, `list({prefix, limit, cursor})` and `delete(name)` too. They go beside the device's syncs, and a failure is thrown to you, not told to `error`. Up to 256 KB a file, 20 MB and 500 files in all. The ideas are in the guide [Sending large data, showing pictures](https://iot.sandbox-kit.com/docs/files.html).

## Secrets

A page's visitors can read everything in it. Do not put a device token or an API key into a page you publish.

## Development

`npm install && npm test`. `test/scenarios/iot.json` says step by step what a device must do; every client library of Sandbox Kit plays the same file. It is copied from the server's repository, so propose changes in an issue. To run against a real server: `SANDBOX_KIT_URL=https://iot.sandbox-kit.com/v1/w/<ID> npm test` (the workspace needs a channel `room`).

MIT License

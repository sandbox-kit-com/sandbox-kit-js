# sandbox-kit (JavaScript)

[日本語](README.ja.md)

Client library for [Sandbox Kit](https://sandbox-kit.com/): a place to try and learn cloud services, free and with no sign-up. It runs in browsers and in Node.js (20 or later), and has no dependencies.

Now in it: **`sandbox-kit/iot`**, a device of [IoT Sandbox Kit](https://iot.sandbox-kit.com/). The virtual devices on its management screen run on this library, so what you see there is what your program does.

> Version 0.x: names may still change. Sandbox Kit promises nothing about storage or availability; do not use it for work.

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

## Secrets

A page's visitors can read everything in it. Do not put a device token or an API key into a page you publish.

## Development

`npm install && npm test`. `test/scenarios/iot.json` says step by step what a device must do; every client library of Sandbox Kit plays the same file. It is copied from the server's repository, so propose changes in an issue. To run against a real server: `SANDBOX_KIT_URL=https://iot.sandbox-kit.com/v1/w/<ID> npm test` (the workspace needs a channel `room`).

MIT License

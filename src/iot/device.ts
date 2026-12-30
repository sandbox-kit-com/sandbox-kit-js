/**
 * A device of IoT Sandbox Kit. It says hello, then syncs again and again: everything you queued goes
 * up, everything waiting for the device comes down, and the server says when to come back.
 *
 * What it takes care of: temporary tokens and the device token, retrying without doubling records or
 * losing commands, waiting (long polling) while someone is operating the device, and keeping
 * measured times right even when the local clock is wrong.
 */
import { ApiError, FILE_TIMEOUT_MS, randomKey, request, systemClock, tries, workspaceUrl } from '../core.js';
import type { Clock, Fetch, JsonObject, Json } from '../core.js';
import { Files } from './files.js';
import { sha256 } from './key.js';
import type { DeviceKey } from './key.js';

export type Level = 'debug' | 'info' | 'warn' | 'error';

export interface ReceivedCommand {
  id: string;
  name: string;
  args: JsonObject;
  /** False for a message: nothing is returned for it. */
  needs_result: boolean;
  from?: string | null;
  [key: string]: unknown;
}

/** Keeps the device token across restarts. Without one, a restarted device has lost its token. */
export interface TokenStore {
  load(): string | null | undefined;
  /** Throw when it could not be saved: the device then does not confirm it, and gets it again. */
  save(token: string | null): void;
}

export interface DeviceOptions {
  /** The API URL of the workspace: `https://iot.sandbox-kit.com/v1/w/<ID>`. */
  url: string;
  /** A value that tells this device apart, the same after a restart. */
  hardwareId: string;
  /** The model, for example `esp32-s3`. Firmware is delivered per model. */
  hardware?: string;
  firmwareVersion?: string;
  /** Anything else to tell in hello. */
  info?: JsonObject;
  /** The device token, when the device was registered on the screen. */
  deviceToken?: string;
  /** For provisioning: the device gets its own device token in its first hello. */
  provisioningToken?: string;
  store?: TokenStore;
  /** Signs hello with a key instead of showing a token. Until the server knows the key, the device is identified only. */
  key?: DeviceKey;
  /** Wait for instructions while the device is active (default true). */
  wait?: boolean;
  /** Uploads closer together than this go up in one request (default 1000). */
  batchMs?: number;
  /** Records kept while there is no connection; the oldest are dropped first (default 1000). */
  maxRecords?: number;
  timeoutMs?: number;
  fetch?: Fetch;
  clock?: Clock;
  random?: () => number;
}

export type Phase = 'stopped' | 'idle' | 'hello' | 'sync' | 'waiting';

export interface DeviceEvents {
  /** The state asked for changed (or this is the first one since the start). */
  desired: (value: JsonObject, version: number) => void;
  config: (value: JsonObject, version: number) => void;
  /** A command without a handler of onCommand(). Return its result with result(). */
  command: (command: ReceivedCommand) => void;
  firmware: (firmware: JsonObject) => void;
  trust: (trust: JsonObject) => void;
  /** Said hello: the name and the assurance the server gave. */
  hello: (name: string, authentication: string) => void;
  /** The device was given its own device token, and it was saved. */
  deviceToken: (token: string) => void;
  /** Something about `phase`, `name`, `nextAt`… changed. */
  change: () => void;
  request: (path: string, body: JsonObject) => void;
  /** `status` is 0 when no answer came; `error` is then `network`, `timeout`, or `cut` (the device ended it to send at once, or was stopped). */
  response: (path: string, status: number, body: JsonObject) => void;
  /** A request failed, or a handler threw. The device goes on by itself unless it is stopped. */
  error: (error: Error) => void;
  /** Uploads that will never be sent: too many kept, or refused by the server. */
  dropped: (count: number, reason: string) => void;
}

interface QueuedRecord { channel: string; at: number; record: JsonObject }
interface Batch { key: string; body: JsonObject; count: number }

const WAIT_S = 25;
const RECORDS_AT_ONCE = 500;
const LINES_AT_ONCE = 50;
const SLOW_MS = 300_000;

export class Device {
  readonly options: DeviceOptions;
  /**
   * Files: `put`, `get`, `info`, `list`, `delete`, with the token the device has (no API key). They go
   * beside the syncs, and a failure is thrown to you, not told to `error`.
   */
  readonly files: Files;
  /** The name the server gave, after the first hello. */
  name: string | null = null;
  /** `none` (identified only), `token` or `key`; null before the first hello. */
  authentication: string | null = null;
  phase: Phase = 'stopped';
  running = false;
  /** When the next request is due (the local clock). */
  nextAt = 0;
  /** The seconds the server asked for in the last answer. */
  nextSync: number | null = null;
  activeUntil: number | null = null;
  wait: boolean;
  desired: JsonObject | null = null;
  config: JsonObject | null = null;
  /** What this device reported (merged). */
  reported: JsonObject = {};

  private readonly fetch: Fetch;
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly listeners: { [K in keyof DeviceEvents]?: DeviceEvents[K][] } = {};
  private readonly handlers = new Map<string, (command: ReceivedCommand) => unknown>();
  private token: string | null;
  private temporary: string | null = null;
  private temporaryEndsAt = 0;
  private helloKey: string | null = null;
  /** One random part per start and a number: never the same key for two different requests. */
  private keyBase = '';
  private keys = 0;
  /** Server time minus local time; null until the first answer. */
  private offset: number | null = null;
  private have: { desired?: number; config?: number; trust?: number; commands?: number } = {};
  private records: QueuedRecord[] = [];
  private up: { reported?: JsonObject; info?: JsonObject; logs: Json[]; events: Json[]; results: Json[]; firmware: Json[]; active?: boolean } = { logs: [], events: [], results: [], firmware: [] };
  /** Taken from the queue and sent, not answered yet. Goes again with the same key until it is. */
  private batch: Batch | null = null;
  private lastUploadAt = -Infinity;
  private failures = 0;
  private refusals = 0;
  private notBefore = 0;
  private timer: unknown = null;
  private flight: { promise: Promise<void>; abort: AbortController; waiting: boolean } | null = null;

  constructor(options: DeviceOptions) {
    if (!options.hardwareId) throw new TypeError('hardwareId is needed: a value that tells this device apart');
    this.options = { ...options, url: workspaceUrl(options.url) };
    this.wait = options.wait ?? true;
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.clock = options.clock ?? systemClock;
    this.random = options.random ?? Math.random;
    this.token = options.store?.load() || options.deviceToken || null;
    this.files = new Files((o, path, upload) => {
      const key = o.method === 'PUT' ? this.nextKey() : undefined;
      let again = true;
      const ask = async (): ReturnType<typeof request> => {
        const token = await this.usable();
        try {
          return await request(this.options.url + (upload ? '/device' : '') + path, {
            ...o, key, token, signal: new AbortController().signal, fetch: this.fetch, clock: this.clock,
            timeoutMs: Math.max(this.options.timeoutMs ?? 0, FILE_TIMEOUT_MS),
          });
        } catch (e) {
          if (!(e instanceof ApiError) || e.status !== 401 || !again) throw e;
          again = false; // the temporary token ended: once more with a new one
          if (this.temporary === token) this.temporary = null;
          return ask();
        }
      };
      return tries(this.clock, ask);
    });
  }

  on<K extends keyof DeviceEvents>(event: K, listener: DeviceEvents[K]): this {
    ((this.listeners[event] ??= []) as DeviceEvents[K][]).push(listener);
    return this;
  }

  /**
   * Handles the commands of one name. What it returns (or resolves to) is the result; when it
   * throws, the command failed and the message is the result.
   */
  onCommand(name: string, handler: (command: ReceivedCommand) => unknown): this {
    this.handlers.set(name, handler);
    return this;
  }

  get deviceToken(): string | null { return this.token; }

  // ---- Running -------------------------------------------------------------------------------

  /** Says hello, then keeps syncing until stop(). */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.nextAt = 0;
    this.notBefore = 0;
    if (!this.flight) this.phase = 'idle';
    this.changed();
    this.schedule();
  }

  /** Stops, and cuts short a request on its way. What was queued stays queued. */
  stop(): void {
    this.running = false;
    this.clock.clearTimeout(this.timer);
    this.timer = null;
    this.flight?.abort.abort();
    if (!this.flight) this.phase = 'stopped';
    this.changed();
  }

  /** Says hello now, also while stopped. Rejects when it is refused. */
  hello(): Promise<void> { return this.once(() => this.sayHello()); }

  /** Syncs once now without waiting, also while stopped (saying hello first when needed). */
  async sync(): Promise<void> {
    await this.once(async () => {
      if (!this.temporary) await this.sayHello();
      try {
        await this.exchange(false);
      } catch (e) {
        if (!(e instanceof ApiError) || e.status !== 401) throw e;
        await this.sayHello();
        await this.exchange(false);
      }
    });
  }

  // ---- Sending up ----------------------------------------------------------------------------

  /** Sends a record to a channel. Give `time` in the record when it was measured earlier. */
  send(channel: string, record: JsonObject): void {
    this.records.push({ channel, at: this.clock.now(), record });
    const over = this.records.length - (this.options.maxRecords ?? 1000);
    if (over > 0) {
      this.records.splice(0, over);
      this.emit('dropped', over, 'too_many');
    }
    this.uploadSoon();
  }

  /** Reports the current state. It is merged; null removes a key. */
  report(state: JsonObject): void {
    for (const [k, v] of Object.entries(state)) {
      if (v === null) delete this.reported[k]; else this.reported[k] = v;
    }
    this.up.reported = { ...this.up.reported, ...state };
    this.uploadSoon();
  }

  event(type: string, data: JsonObject = {}, level: Level = 'info'): void {
    this.up.events.push({ type, level, data });
    this.uploadSoon();
  }

  log(message: string, level: Level = 'info'): void {
    this.up.logs.push({ level, message });
    this.uploadSoon();
  }

  /** What the device is, when it changed (`rssi`, `free_heap`…). */
  info(values: JsonObject): void {
    this.up.info = { ...this.up.info, ...values };
    this.uploadSoon();
  }

  /** The result of a command. Only for commands without a handler of onCommand(). */
  result(id: string, status: 'done' | 'failed' = 'done', result: JsonObject = {}): void {
    this.up.results.push({ id, status, result });
    this.uploadSoon();
  }

  firmwareStatus(status: 'downloading' | 'installing' | 'done' | 'failed', version: string, message?: string): void {
    this.up.firmware.push(message === undefined ? { status, version } : { status, version, message });
    if (status === 'done') this.options.firmwareVersion = version;
    this.uploadSoon();
  }

  /** The device has connected with this version of the trust set. */
  trustReached(version: number): void {
    this.have.trust = version;
    this.up.active ??= false; // nothing but `have` to tell, but tell it now
    this.uploadSoon();
  }

  /** Asks the server to answer at once for a while (just after a button press, for example). */
  active(): void {
    this.up.active = true;
    this.uploadSoon();
  }

  // ---- The device token ----------------------------------------------------------------------

  /** Writes another device token in (null: it was lost), and says hello again. */
  setDeviceToken(token: string | null): void {
    this.token = token;
    try { this.options.store?.save(token); } catch (e) { this.fail(e); }
    this.sayHelloAgain();
  }

  /** Drops the temporary token, so the next request is a hello. */
  sayHelloAgain(): void {
    this.temporary = null;
    this.helloKey = null;
    this.failures = this.refusals = 0;
    this.notBefore = 0;
    this.nextAt = 0;
    this.cutWait();
    this.schedule();
  }

  // ---- The loop ------------------------------------------------------------------------------

  private emit<K extends keyof DeviceEvents>(event: K, ...args: Parameters<DeviceEvents[K]>): void {
    for (const listener of (this.listeners[event] ?? []) as ((...a: Parameters<DeviceEvents[K]>) => void)[]) {
      try { listener(...args); } catch (e) { if (event !== 'error') this.fail(e); }
    }
  }

  private fail(e: unknown): void { this.emit('error', e instanceof Error ? e : new Error(String(e))); }
  private changed(): void { this.emit('change'); }

  private hasUploads(): boolean {
    const u = this.up;
    return this.batch !== null || this.records.length > 0 || u.reported !== undefined || u.info !== undefined || u.active !== undefined ||
      u.logs.length + u.events.length + u.results.length + u.firmware.length > 0;
  }

  /** Something to send: do not wait for the next sync, nor for the end of a wait. */
  private uploadSoon(): void {
    if (!this.running) return;
    if (this.flight?.waiting && this.uploadAt() <= this.clock.now()) this.cutWait();
    this.schedule();
  }

  private uploadAt(): number { return Math.max(this.notBefore, this.lastUploadAt + (this.options.batchMs ?? 1000)); }
  private cutWait(): void { if (this.flight?.waiting) this.flight.abort.abort(); }

  private schedule(): void {
    this.clock.clearTimeout(this.timer);
    this.timer = null;
    if (!this.running) return;
    const uploads = this.hasUploads();
    if (this.flight) {
      // While waiting, uploads that came too soon after the last go when their time comes.
      if (this.flight.waiting && uploads) this.timer = this.clock.setTimeout(() => { this.cutWait(); }, Math.max(0, this.uploadAt() - this.clock.now()));
      return;
    }
    const at = uploads ? Math.min(this.nextAt, this.uploadAt()) : this.nextAt;
    this.timer = this.clock.setTimeout(() => { void this.turn(); }, Math.max(0, Math.max(at, this.notBefore) - this.clock.now()));
  }

  private async turn(): Promise<void> {
    if (!this.running || this.flight) return;
    const uploads = this.hasUploads();
    // A hello shortly before the temporary token ends saves a refused request.
    const hello = !this.temporary || this.clock.now() >= this.temporaryEndsAt;
    try {
      await this.fly(!hello && !uploads && this.wait, () => (hello ? this.sayHello() : this.exchange(!uploads && this.wait)));
      this.failures = 0;
    } catch (e) {
      this.recover(e);
    }
    this.schedule();
  }

  /** One request at a time: runs after the one on its way (a wait is cut short). */
  private async once(run: () => Promise<void>): Promise<void> {
    while (this.flight) {
      this.cutWait();
      await this.flight.promise.catch(() => undefined);
    }
    try {
      await this.fly(false, run);
      this.failures = 0;
    } catch (e) {
      this.recover(e);
      throw e;
    } finally {
      this.schedule();
    }
  }

  private async fly(waiting: boolean, run: () => Promise<void>): Promise<void> {
    const flight = { promise: Promise.resolve(), abort: new AbortController(), waiting };
    this.flight = flight;
    this.schedule();
    flight.promise = run();
    try {
      await flight.promise;
    } finally {
      this.flight = null;
      this.phase = this.running ? 'idle' : 'stopped';
      this.changed();
    }
  }

  /** What to do after a failure. Nothing queued is lost, except what the server refuses for good. */
  private recover(e: unknown): void {
    const now = this.clock.now();
    if (!(e instanceof ApiError)) { this.notBefore = now + this.backoff(); this.fail(e); return; }
    if (e.code === 'cut') { this.nextAt = now; return; }
    if (e.status === 401 && this.temporary) {
      // The temporary token ended: hello, then the same batch again. When that keeps happening,
      // another device is saying hello with this hardware ID; do not fight at full speed.
      this.temporary = null;
      this.nextAt = now;
      this.notBefore = ++this.refusals > 2 ? now + this.backoff() : now;
    } else if (e.status === 401 && e.code === 'unknown_token' && this.token && this.options.provisioningToken) {
      this.token = null;
      this.helloKey = null;
      this.notBefore = this.nextAt = now;
    } else if (e.status === 401 || e.status === 403) {
      // Someone has to change something on the screen first.
      this.temporary = null;
      this.helloKey = null;
      this.notBefore = now + SLOW_MS;
    } else if (e.status === 404) {
      this.running = false;
      this.phase = 'stopped';
    } else if (e.status === 429 || e.status === 0 || e.status >= 500) {
      const wait = this.backoff();
      this.notBefore = now + (e.retryAfter !== null ? this.jitter(e.retryAfter * 1000) : wait);
    } else {
      // Refused for what it says: the same again would be refused again.
      if (this.batch) {
        this.emit('dropped', this.batch.count, e.code);
        this.batch = null;
      }
      this.helloKey = null;
      this.notBefore = now + this.backoff();
    }
    this.emit('error', e);
    this.changed();
  }

  private nextKey(): string { return (this.keyBase ||= randomKey(this.random)) + '-' + ++this.keys; }

  /** 1 s, 2 s, 4 s … up to 5 minutes, spread so that many devices do not come back together. */
  private backoff(): number { return this.jitter(Math.min(SLOW_MS, 1000 * 2 ** this.failures++)); }
  private jitter(ms: number): number { return Math.round(ms * (1 + this.random() * 0.2)); }

  private async call(path: '/hello' | '/sync', body: JsonObject, key: string | undefined, token: string | null, waiting: boolean, sign?: DeviceKey): Promise<JsonObject> {
    const flight = this.flight!;
    this.phase = path === '/hello' ? 'hello' : waiting ? 'waiting' : 'sync';
    this.emit('request', path, body);
    this.changed();
    try {
      const text = JSON.stringify(body);
      const answer = await request(this.options.url + path, {
        method: 'POST', body: text, headers: sign && await this.signed(sign, path, text),
        token, key, signal: flight.abort.signal, fetch: this.fetch, clock: this.clock,
        timeoutMs: (this.options.timeoutMs ?? 15_000) + (waiting ? WAIT_S * 1000 : 0),
      });
      this.emit('response', path, answer.status, answer.body);
      return answer.body;
    } catch (e) {
      if (flight.abort.signal.aborted) {
        this.emit('response', path, 0, { ok: false, error: 'cut' });
        throw new ApiError(0, 'cut', 'cut short');
      }
      if (e instanceof ApiError) this.emit('response', path, e.status, { ok: false, error: e.code, message: e.message });
      throw e;
    }
  }

  /** The temporary token, after a hello when there is none that still works. */
  private async usable(): Promise<string> {
    for (let i = 0; i < 4; i++) {
      if (this.temporary && this.clock.now() < this.temporaryEndsAt) return this.temporary;
      if (this.flight && !this.flight.waiting) await this.flight.promise.catch(() => undefined);
      else await this.hello();
    }
    throw new ApiError(0, 'network', 'the device is not connected');
  }

  /** The headers that prove who sends this body. A signature is taken once, and only near its time. */
  private async signed(key: DeviceKey, path: string, body: string): Promise<Record<string, string>> {
    if (this.offset === null) {
      const url = new URL(this.options.url);
      const asked = this.clock.now();
      const { body: j } = await request(url.origin + '/v1/time', {
        method: 'GET', timeoutMs: this.options.timeoutMs ?? 15_000, signal: this.flight!.abort.signal, fetch: this.fetch, clock: this.clock,
      });
      if (typeof j.epoch_ms === 'number') this.offset = j.epoch_ms - Math.round((asked + this.clock.now()) / 2);
    }
    const time = String(Math.floor((this.clock.now() + (this.offset ?? 0)) / 1000));
    const message = `POST\n${new URL(this.options.url).pathname}${path}\n${time}\n${await sha256(body)}`;
    return { [key.certificate ? 'X-Device-Cert' : 'X-Device-Key']: key.fingerprint, 'X-Signature-Time': time, 'X-Signature': await key.sign(message) };
  }

  /** Signed when there is a key. One the server does not know yet is told to it, for pairing or provisioning. */
  private async greet(body: JsonObject): Promise<JsonObject> {
    const key = this.options.key;
    for (let replays = 0; key; replays++) {
      try {
        // Each try has a signature of its own: the same one would be refused as a replay.
        const { provisioning_token: _, ...plain } = body;
        return await this.call('/hello', plain, undefined, null, false, key);
      } catch (e) {
        const why = e instanceof ApiError && e.code === 'bad_signature' ? e.message : '';
        // The connection was cut before the answer, and the browser sent the same again: sign another one.
        if (why.startsWith('this signature was already used') && replays === 0) continue;
        if (!why.startsWith('no registered')) {
          this.offset = null; // perhaps the clock was set: ask for the time again
          throw e;
        }
      }
      body.public_key = key.publicKey;
      break;
    }
    // Sent again with the same key, a hello whose answer was lost gives the same answer.
    this.helloKey ??= this.nextKey();
    return this.call('/hello', body, this.helloKey, this.token, false);
  }

  private async sayHello(): Promise<void> {
    const o = this.options;
    const body: JsonObject = { hardware_id: o.hardwareId, ...o.info };
    if (o.hardware) body.hardware = o.hardware;
    if (o.firmwareVersion) body.firmware_version = o.firmwareVersion;
    if (!this.token && o.provisioningToken) body.provisioning_token = o.provisioningToken;
    if (Object.keys(this.have).length > 0) body.have = { ...this.have };
    this.temporary = null;
    const asked = this.clock.now();
    const j = await this.greet(body);
    this.helloKey = null;
    this.temporary = String(j.temporary_token);
    this.name = String(j.device);
    this.authentication = String(j.authentication);
    if (typeof j.epoch_ms === 'number') this.offset = j.epoch_ms - Math.round((asked + this.clock.now()) / 2);
    const ends = Date.parse(String(j.expires)) - (typeof j.epoch_ms === 'number' ? j.epoch_ms : NaN);
    this.temporaryEndsAt = this.clock.now() + (ends > 0 ? Math.max(ends - 15_000, ends / 2) : Infinity);
    let again = false;
    if (typeof j.device_token === 'string') {
      try {
        // Saved first, used after: saying hello with it tells the server it was kept.
        o.store?.save(j.device_token);
        this.token = j.device_token;
        this.temporary = null;
        again = true;
        this.emit('deviceToken', j.device_token);
      } catch (e) { this.fail(e); }
    }
    // Provisioned with a key: the first hello signed with it tells the server the device has it.
    if (body.provisioning_token !== undefined && body.public_key !== undefined) { this.temporary = null; again = true; }
    this.emit('hello', this.name, this.authentication);
    this.take(j, false);
    if (again) this.nextAt = this.clock.now();
  }

  private async exchange(waiting: boolean): Promise<void> {
    this.batch ??= this.takeBatch();
    const body: JsonObject = { ...this.batch?.body };
    if (Object.keys(this.have).length > 0) body.have = { ...this.have };
    // Uploads never wait: if a wait is cut, it has nothing that could have been taken or not.
    if (waiting && !this.batch) body.can_wait = WAIT_S;
    const j = await this.call('/sync', body, this.batch?.key, this.temporary, waiting);
    this.refusals = 0;
    if (this.batch) this.lastUploadAt = this.clock.now();
    this.batch = null;
    this.take(j, waiting);
  }

  /** Moves what is queued into one request. */
  private takeBatch(): Batch | null {
    if (!this.hasUploads()) return null;
    const u = this.up;
    const body: JsonObject = {};
    const records = this.records.splice(0, RECORDS_AT_ONCE);
    if (records.length > 0) {
      const channels: { [channel: string]: Json[] } = {};
      for (const r of records) {
        (channels[r.channel] ??= []).push('time' in r.record || this.offset === null ? r.record : { ...r.record, time: r.at + this.offset });
      }
      body.records = channels;
    }
    if (u.reported) body.reported = u.reported;
    if (u.info) body.info = u.info;
    const lines = { logs: u.logs.splice(0, LINES_AT_ONCE), events: u.events.splice(0, LINES_AT_ONCE), results: u.results.splice(0, LINES_AT_ONCE) };
    for (const [k, v] of Object.entries(lines)) if (v.length > 0) body[k] = v;
    const firmware = u.firmware.shift();
    if (firmware !== undefined) body.firmware_status = firmware;
    if (u.active) body.active = true;
    delete u.reported; delete u.info; delete u.active;
    return { key: this.nextKey(), body, count: records.length + lines.logs.length + lines.events.length + lines.results.length };
  }

  /** What came down, and when to come back. */
  private take(j: JsonObject, waited: boolean): void {
    const now = this.clock.now();
    const desired = j.desired as { value: JsonObject; version: number } | undefined;
    const config = j.config as { value: JsonObject; version: number } | undefined;
    const commands = (Array.isArray(j.commands) ? j.commands : []) as unknown as ReceivedCommand[];
    this.nextSync = typeof j.next_sync === 'number' ? j.next_sync : 60;
    this.activeUntil = typeof j.active_until === 'string' ? Date.parse(j.active_until) - (this.offset ?? 0) : null;
    const active = j.active_until !== undefined || j.always_active === true;
    // Active: wait for the next instruction at once. `load` says the server is not taking waits now.
    let delay = active && !waited && this.wait && j.load === undefined ? 0 : this.jitter(this.nextSync * 1000);
    if (waited && delay === 0 && !desired && !config && commands.length === 0) delay = 250;
    this.nextAt = now + delay;
    // A busy server stretches the interval; uploads keep to it too, and go up together then.
    if (j.load === 'busy' || j.load === 'overloaded') this.notBefore = this.nextAt;

    if (desired) { this.desired = desired.value; this.have.desired = desired.version; this.emit('desired', desired.value, desired.version); }
    if (config) { this.config = config.value; this.have.config = config.version; this.emit('config', config.value, config.version); }
    const got = this.have.commands ?? -1;
    if (typeof j.last_command === 'number') this.have.commands = Math.max(got, j.last_command);
    // Handed over again after a lost answer: each command runs once.
    for (const c of commands) if (Number(c.id) > got) void this.run(c);
    if (j.firmware) this.emit('firmware', ((j.firmware as JsonObject).firmware ?? j.firmware) as JsonObject);
    if (j.trust) this.emit('trust', j.trust as JsonObject);
  }

  private async run(command: ReceivedCommand): Promise<void> {
    const handler = this.handlers.get(command.name);
    if (!handler) { this.emit('command', command); return; }
    let status: 'done' | 'failed' = 'done';
    let result: unknown;
    try {
      result = await handler(command);
    } catch (e) {
      status = 'failed';
      result = { message: e instanceof Error ? e.message : String(e) };
    }
    if (command.needs_result === false) return;
    const object = result !== null && typeof result === 'object' && !Array.isArray(result);
    this.result(command.id, status, (object ? result : result === undefined ? {} : { value: result }) as JsonObject);
  }
}

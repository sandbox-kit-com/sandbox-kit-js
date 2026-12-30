/**
 * A program of yours that works with devices: a page with a chart and switches, a script. It reads
 * what channels and devices have, gives instructions, and is told when something changes.
 *
 * What it takes care of: one wait for everything you follow (the server has few places for waits),
 * reading what changed, connecting again without missing a change, not waiting while the page is
 * hidden, and sending again without doubling when an answer was lost.
 */
import { ApiError, FILE_TIMEOUT_MS, randomKey, request, systemClock, tries, workspaceUrl } from '../core.js';
import type { Clock, Fetch, Json, JsonObject } from '../core.js';
import { Files } from './files.js';

export interface AppOptions {
  /** The API URL of the workspace: `https://iot.sandbox-kit.com/v1/w/<ID>`. */
  url: string;
  /**
   * An API key of the workspace. Reading channels usually works without one; device states,
   * commands and variables need one. Everyone who sees a page can read the key in it.
   */
  key?: string;
  /** Keep waiting for changes while the page is hidden (default false). */
  waitWhenHidden?: boolean;
  timeoutMs?: number;
  fetch?: Fetch;
  clock?: Clock;
  random?: () => number;
}

export interface ChannelRecord {
  /** When it was measured. */
  time: string;
  /** When the server received it. */
  received: string;
  device: string | null;
  authentication: string | null;
  values: { [field: string]: number | boolean | string };
}

export interface DeviceState {
  device: string;
  /** What was asked for. */
  desired: JsonObject;
  version: number;
  desired_updated: string | null;
  /** What the device says it is. */
  reported: JsonObject;
  reported_updated: string | null;
  reported_version: number;
}

export interface Variable {
  name: string;
  value: Json;
  version: number;
  updated: string | null;
  updated_by: string | null;
}

export interface SentCommand {
  id: string;
  device: string;
  name: string;
  args: JsonObject;
  /** `queued`, `delivered`, `done`, `failed` or `expired`. */
  status: string;
  needs_result: boolean;
  /** What the device returned. */
  result: JsonObject | null;
  created: string;
  expires: string;
  delivered: string | null;
  finished_at: string | null;
}

export interface Rollup { start: string; local_start: string; field: string; count: number; avg: number; min: number; max: number }

export interface RecordsQuery { from?: Date | string | number; to?: Date | string | number; device?: string; limit?: number; cursor?: string }
export interface RollupsQuery { period?: 'hour' | 'day'; field?: string; from?: Date | string | number; to?: Date | string | number; limit?: number }
export interface CommandOptions {
  /** How long the command may wait for the device (default: a day, decided by the server). */
  expiresS?: number;
  /** False for a message: the device returns nothing for it. */
  needsResult?: boolean;
}

/** Stops following. */
export type Stop = () => void;

type Kind = 'channels' | 'devices' | 'vars' | 'commands';
interface Target {
  kind: Kind;
  name: string;
  /** The device of a command. */
  device?: string;
  listeners: Set<{ value: (value: never) => void; error?: (error: Error) => void }>;
  /** What the listeners were told last, and its text to tell a change by. */
  value?: unknown;
  text?: string;
}

const WAIT_S = 25;
const MOST = 20;

export class App {
  readonly url: string;
  /** Files: `put`, `get`, `info`, `list`, `delete`. They need a key, unless the folder is open to anyone. */
  readonly files: Files;
  private readonly o: AppOptions;
  private readonly fetch: Fetch;
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly targets = new Map<string, Target>();
  private readonly errorListeners = new Set<(error: Error) => void>();
  private cursor: string | null = null;
  private looping = false;
  private closed = false;
  /** Ends the wait on its way, or the pause after a failure. */
  private cut: (() => void) | null = null;
  private wake: (() => void) | null = null;

  constructor(options: AppOptions) {
    this.url = workspaceUrl(options.url);
    this.o = options;
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.clock = options.clock ?? systemClock;
    this.random = options.random ?? Math.random;
    this.files = new Files((o, path) => {
      const key = o.method === 'PUT' ? randomKey(this.random) : undefined;
      return tries(this.clock, () => request(this.url + path, {
        ...o, key, token: this.o.key ?? null, signal: new AbortController().signal, fetch: this.fetch, clock: this.clock,
        timeoutMs: Math.max(this.o.timeoutMs ?? 0, FILE_TIMEOUT_MS),
      }));
    });
    if (typeof document !== 'undefined' && !options.waitWhenHidden) document.addEventListener('visibilitychange', this.onVisibility);
  }

  // ---- Reading ---------------------------------------------------------------------------------

  /** The record measured last, or null. */
  async latest(channel: string, query: { device?: string } = {}): Promise<ChannelRecord | null> {
    return (await this.get(`/channels/${part(channel)}/latest`, query)).record as unknown as ChannelRecord | null;
  }

  /** A page of records, newest first. Pass `next_cursor` as `cursor` for the next page. */
  async records(channel: string, query: RecordsQuery = {}): Promise<{ records: ChannelRecord[]; next_cursor: string | null }> {
    const j = await this.get(`/channels/${part(channel)}/records`, query);
    return { records: j.records as unknown as ChannelRecord[], next_cursor: (j.next_cursor as string | null) ?? null };
  }

  /** Every record of a range, newest first, page by page: `for await (const r of app.allRecords('room'))`. */
  async *allRecords(channel: string, query: RecordsQuery = {}): AsyncGenerator<ChannelRecord, void, void> {
    let cursor: string | null | undefined = query.cursor;
    do {
      const page: { records: ChannelRecord[]; next_cursor: string | null } = await this.records(channel, { limit: 100, ...query, cursor: cursor ?? undefined });
      yield* page.records;
      cursor = page.next_cursor;
    } while (cursor);
  }

  /** Count, average, minimum and maximum per hour or day: for long charts. */
  async rollups(channel: string, query: RollupsQuery = {}): Promise<Rollup[]> {
    return (await this.get(`/channels/${part(channel)}/rollups`, query)).rollups as unknown as Rollup[];
  }

  /** The desired and the reported state of a device. */
  async state(device: string): Promise<DeviceState> {
    return (await this.get(`/devices/${part(device)}/state`)) as unknown as DeviceState;
  }

  /** A shared variable. One never written has the value null and the version 0. */
  async variable(name: string): Promise<Variable> {
    return (await this.get(`/vars/${part(name)}`)) as unknown as Variable;
  }

  // ---- Sending and operating ---------------------------------------------------------------------

  /** Sends a record to a channel. */
  async send(channel: string, record: JsonObject): Promise<void> {
    await this.post(`/channels/${part(channel)}`, record);
  }

  /** Asks a device to be in a state. It is merged; null removes a key. The device reports when it is. */
  async setDesired(device: string, state: JsonObject): Promise<void> {
    await this.post(`/devices/${part(device)}/state/set`, { desired: state });
  }

  async setVariable(name: string, value: Json): Promise<void> {
    await this.post(`/vars/${part(name)}/set`, { value });
  }

  /** Has a device do something once. `await command.finished()` waits for its result. */
  async command(device: string, name: string, args: JsonObject = {}, options: CommandOptions = {}): Promise<Command> {
    return (await this.sendCommand(`/devices/${part(device)}/commands`, name, args, options))[0]!;
  }

  /** The same to every device with a tag, or of a profile. */
  async commandAll(to: { tag: string } | { profile: string }, name: string, args: JsonObject = {}, options: CommandOptions = {}): Promise<Command[]> {
    return this.sendCommand('tag' in to ? `/tags/${part(to.tag)}/commands` : `/profiles/${part(to.profile)}/commands`, name, args, options);
  }

  /** A command sent before. */
  async getCommand(device: string, id: string): Promise<Command> {
    return new Command(this, (await this.get(`/devices/${part(device)}/commands/${part(id)}`)).command as JsonObject);
  }

  private async sendCommand(path: string, name: string, args: JsonObject, o: CommandOptions): Promise<Command[]> {
    const body: JsonObject = { name, args };
    if (o.expiresS !== undefined) body.expires_s = o.expiresS;
    if (o.needsResult !== undefined) body.needs_result = o.needsResult;
    return ((await this.post(path, body)).commands as JsonObject[]).map((c) => new Command(this, c));
  }

  // ---- Following ---------------------------------------------------------------------------------

  /**
   * Tells the newest record of a channel: now, and each time one arrives (null: none yet). When
   * several arrive at once only the newest is told; records() has them all.
   */
  onRecord(channel: string, listener: (record: ChannelRecord | null) => void, error?: (error: Error) => void): Stop {
    return this.follow('channels', channel, { value: listener as (v: never) => void, error });
  }

  /** Tells the state of a device: now, and each time the device reports. */
  onState(device: string, listener: (state: DeviceState) => void, error?: (error: Error) => void): Stop {
    return this.follow('devices', device, { value: listener as (v: never) => void, error });
  }

  /** Tells the value of a shared variable: now, and each time it is written. */
  onVariable(name: string, listener: (value: Json, variable: Variable) => void, error?: (error: Error) => void): Stop {
    return this.follow('vars', name, { value: ((v: Variable) => listener(v.value, v)) as (v: never) => void, error });
  }

  /** Errors while following, when they last longer than one try. The app goes on by itself; without a listener they go to the console. */
  onError(listener: (error: Error) => void): Stop {
    this.errorListeners.add(listener);
    return () => { this.errorListeners.delete(listener); };
  }

  /** Stops following everything. */
  close(): void {
    this.closed = true;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility);
    const all = [...this.targets.values()];
    this.targets.clear();
    this.cut?.();
    this.wake?.();
    for (const t of all) for (const l of t.listeners) if (t.kind === 'commands') l.error?.(new ApiError(0, 'closed', 'the app was closed'));
  }

  /** Used by Command. */
  followCommand(command: SentCommand, value: (command: SentCommand) => void, error: (error: Error) => void): Stop {
    return this.follow('commands', command.id, { value: value as (v: never) => void, error }, command.device);
  }

  private follow(kind: Kind, name: string, listener: { value: (value: never) => void; error?: (error: Error) => void }, device?: string): Stop {
    if (this.closed) throw new Error('the app was closed');
    const id = `${kind}:${name}`;
    let target = this.targets.get(id);
    if (!target) {
      if (this.targets.size >= MOST) throw new RangeError(`one app follows up to ${MOST} things`);
      target = { kind, name, device, listeners: new Set() };
      this.targets.set(id, target);
      this.cursor = null;
      this.cut?.();
    } else if (target.text !== undefined) {
      const known = target;
      void Promise.resolve().then(() => { if (known.listeners.has(listener)) this.call(() => listener.value(known.value as never)); });
    }
    target.listeners.add(listener);
    void this.loop();
    return () => {
      const t = this.targets.get(id);
      if (!t?.listeners.delete(listener) || t.listeners.size > 0) return;
      this.targets.delete(id);
      this.cut?.(); // the wait on its way names it
      this.wake?.();
    };
  }

  private readonly onVisibility = (): void => {
    if (this.hidden()) { this.cut?.(); return; }
    this.cursor = null; // read everything again: the page may have been away for hours
    this.wake?.();
  };

  /** Hidden, and nothing somebody waits for the end of. */
  private hidden(): boolean {
    return typeof document !== 'undefined' && document.hidden && !this.o.waitWhenHidden && ![...this.targets.values()].some((t) => t.kind === 'commands');
  }

  private async loop(): Promise<void> {
    if (this.looping) return;
    this.looping = true;
    await Promise.resolve(); // everything the page follows in one go is in the first request
    let failures = 0;
    while (this.targets.size > 0) {
      if (this.hidden()) { await this.pause(null); continue; }
      const began = this.clock.now();
      try {
        const next = await this.watch();
        failures = 0;
        if (next.ms > 0) await this.pause(next.ms);
        else if (!next.changed && this.clock.now() - began < 1000) await this.pause(250);
      } catch (e) {
        if (e instanceof ApiError && e.code === 'cut') continue;
        this.cursor = null;
        if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 429 && await this.dropRefused()) continue;
        // A single failure that is over at the next try is not worth telling.
        const passing = e instanceof ApiError && (e.status === 0 || e.status === 429 || e.status >= 500);
        if (!passing || failures > 0) this.report(e);
        const wait = Math.min(300_000, 1000 * 2 ** failures++);
        await this.pause(e instanceof ApiError && e.retryAfter !== null ? e.retryAfter * 1000 : Math.round(wait * (1 + this.random() * 0.2)));
      }
    }
    this.looping = false;
    this.cursor = null;
  }

  /** One request to /watch, and the reading of what changed. */
  private async watch(): Promise<{ ms: number; changed: boolean }> {
    const query: { [kind: string]: string | number } = {};
    for (const t of this.targets.values()) query[t.kind] = query[t.kind] === undefined ? t.name : `${query[t.kind]},${t.name}`;
    // Without a cursor the server answers at once with the one of now; then everything is read.
    // Changes between that and the next request are after the cursor, so none is missed.
    const first = this.cursor === null;
    if (!first) { query.cursor = this.cursor!; query.wait = WAIT_S; }
    const abort = new AbortController();
    this.cut = () => abort.abort();
    let j: JsonObject;
    try {
      j = await this.once('GET', '/watch', query, undefined, undefined, abort.signal, WAIT_S * 1000);
    } finally { this.cut = null; }
    const changes = (Array.isArray(j.changes) ? j.changes : []) as { type: string; name?: string; id?: string }[];
    const kinds: { [type: string]: Kind } = { channel: 'channels', device: 'devices', var: 'vars', command: 'commands' };
    const read = first ? [...this.targets.values()] : changes.map((c) => this.targets.get(`${kinds[c.type]}:${c.name ?? c.id}`)).filter((t): t is Target => t !== undefined);
    // Following something new while reading starts over: keep that.
    this.cursor = String(j.cursor);
    try {
      await Promise.all(read.map((t) => this.read(t)));
    } catch (e) {
      this.cursor = null;
      throw e;
    }
    return { ms: first ? 0 : (typeof j.next_watch === 'number' ? j.next_watch : 60) * 1000, changed: first || changes.length > 0 };
  }

  private async read(t: Target): Promise<void> {
    const value: unknown = t.kind === 'channels' ? await this.latest(t.name) : t.kind === 'devices' ? await this.state(t.name) :
      t.kind === 'vars' ? await this.variable(t.name) : (await this.get(`/devices/${part(t.device!)}/commands/${part(t.name)}`)).command;
    const text = JSON.stringify(value);
    if (t.text === text) return;
    t.value = value;
    t.text = text;
    for (const l of [...t.listeners]) this.call(() => l.value(value as never));
  }

  /** Something followed is refused (a wrong name, no right to it): that one is dropped, the rest goes on. */
  private async dropRefused(): Promise<boolean> {
    let dropped = false;
    for (const [id, t] of [...this.targets]) {
      try {
        await this.read(t);
      } catch (e) {
        if (!(e instanceof ApiError) || e.status < 400 || e.status >= 500 || e.status === 429) continue;
        const error = new ApiError(e.status, e.code, `${t.kind === 'vars' ? 'variable' : t.kind.slice(0, -1)} ${t.name}: ${e.message}`, e.requestId, e.retryAfter);
        dropped = this.targets.delete(id) || dropped;
        const told = [...t.listeners].filter((l) => l.error);
        for (const l of told) this.call(() => l.error!(error));
        if (told.length === 0) this.report(error);
      }
    }
    return dropped;
  }

  /** Waits (null: until woken). */
  private pause(ms: number | null): Promise<void> {
    return new Promise((resolve) => {
      const timer = ms === null ? null : this.clock.setTimeout(() => done(), ms);
      const done = (): void => {
        if (timer !== null) this.clock.clearTimeout(timer);
        this.wake = null;
        this.cut = null;
        resolve();
      };
      this.wake = done;
      this.cut = done;
    });
  }

  /** A listener's mistake does not stop the others. */
  private call(run: () => void): void { try { run(); } catch (e) { this.report(e); } }

  private report(e: unknown): void {
    const error = e instanceof Error ? e : new Error(String(e));
    if (this.errorListeners.size === 0) { console.error('sandbox-kit:', error.message); return; }
    for (const l of [...this.errorListeners]) l(error);
  }

  // ---- Requests ----------------------------------------------------------------------------------

  private get(path: string, query: object = {}): Promise<JsonObject> { return this.tries('GET', path, query as Query); }
  private post(path: string, body: JsonObject): Promise<JsonObject> { return this.tries('POST', path, {}, JSON.stringify(body), randomKey(this.random)); }

  private tries(method: 'GET' | 'POST', path: string, query: Query, body?: string, key?: string): Promise<JsonObject> {
    return tries(this.clock, () => this.once(method, path, query, body, key, new AbortController().signal));
  }

  private async once(method: 'GET' | 'POST', path: string, query: Query, body: string | undefined, key: string | undefined, signal: AbortSignal, waitMs = 0): Promise<JsonObject> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) q.set(k, v instanceof Date ? v.toISOString() : String(v));
    const text = q.toString();
    try {
      return (await request(this.url + path + (text ? '?' + text : ''), {
        method, body, key, token: this.o.key ?? null, signal, fetch: this.fetch, clock: this.clock, timeoutMs: (this.o.timeoutMs ?? 15_000) + waitMs,
      })).body;
    } catch (e) {
      if (signal.aborted) throw new ApiError(0, 'cut', 'cut short');
      throw e;
    }
  }
}

type Query = { [key: string]: string | number | Date | undefined | null };

function part(name: string): string {
  if (typeof name !== 'string' || name === '') throw new TypeError('a name is needed');
  return encodeURIComponent(name);
}

/** A command that was sent. */
export class Command implements SentCommand {
  id = ''; device = ''; name = ''; args: JsonObject = {}; status = 'queued'; needs_result = true; result: JsonObject | null = null;
  created = ''; expires = ''; delivered: string | null = null; finished_at: string | null = null;
  private declare readonly app: App;

  constructor(app: App, values: JsonObject) {
    Object.defineProperty(this, 'app', { value: app }); // not shown when the command is printed
    this.update(values);
  }

  private update(v: JsonObject): this {
    const { finished, ...rest } = v;
    Object.assign(this, rest, { finished_at: finished ?? null });
    return this;
  }

  /**
   * Waits until the device has done it (or the command expired), and returns this command with its
   * `status` and `result`. A device that is not active takes it at its next sync, up to a minute
   * later. `timeoutMs`: give up waiting (the command itself stays).
   */
  finished(o: { timeoutMs?: number } = {}): Promise<this> {
    if (ENDED.includes(this.status)) return Promise.resolve(this);
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stop = this.app.followCommand(this, (c) => {
        this.update(c as unknown as JsonObject);
        if (ENDED.includes(this.status)) { end(); resolve(this); }
      }, (e) => { end(); reject(e); });
      const end = (): void => { clearTimeout(timer); stop(); };
      if (o.timeoutMs !== undefined) timer = setTimeout(() => { end(); reject(new ApiError(0, 'timeout', `not finished in ${o.timeoutMs! / 1000} s; it is ${this.status}`)); }, o.timeoutMs);
    });
  }
}

const ENDED = ['done', 'failed', 'expired'];

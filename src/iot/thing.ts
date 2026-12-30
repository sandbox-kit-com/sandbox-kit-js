/** What a device has in common with one behind a gateway: what goes up, and what comes down. */
import type { Clock, Json, JsonObject } from '../core.js';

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

export interface ThingEvents {
  /** The state asked for changed (or this is the first one since the start). */
  desired: (value: JsonObject, version: number) => void;
  config: (value: JsonObject, version: number) => void;
  /** A command without a handler of onCommand(). Return its result with result(). */
  command: (command: ReceivedCommand) => void;
  /** A request failed, or a handler threw. It goes on by itself unless the device is stopped. */
  error: (error: Error) => void;
  /** Uploads that will never be sent: too many kept, or refused by the server. */
  dropped: (count: number, reason: string) => void;
}

interface QueuedRecord { channel: string; at: number; record: JsonObject }
interface Versioned { value: JsonObject; version: number }

const LINES_AT_ONCE = 50;

export abstract class Thing<E extends ThingEvents> {
  desired: JsonObject | null = null;
  config: JsonObject | null = null;
  /** What this device reported (merged). */
  reported: JsonObject = {};

  protected abstract readonly clock: Clock;
  protected readonly listeners: { [K in keyof E]?: E[K][] } = {};
  private readonly handlers = new Map<string, (command: ReceivedCommand) => unknown>();
  protected have: { desired?: number; config?: number; trust?: number; commands?: number } = {};
  protected records: QueuedRecord[] = [];
  protected up: { reported?: JsonObject; info?: JsonObject; logs: Json[]; events: Json[]; results: Json[]; firmware: Json[]; active?: boolean } = { logs: [], events: [], results: [], firmware: [] };

  protected abstract recordsKept(): number;
  protected abstract uploadSoon(): void;

  on<K extends keyof E>(event: K, listener: E[K]): this {
    ((this.listeners[event] ??= []) as E[K][]).push(listener);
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

  /** Sends a record to a channel. Give `time` in the record when it was measured earlier. */
  send(channel: string, record: JsonObject): void {
    this.records.push({ channel, at: this.clock.now(), record });
    const over = this.records.length - this.recordsKept();
    if (over > 0) {
      this.records.splice(0, over);
      this.tell('dropped', over, 'too_many');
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

  /** The result of a command. Only for commands without a handler of onCommand(). */
  result(id: string, status: 'done' | 'failed' = 'done', result: JsonObject = {}): void {
    this.up.results.push({ id, status, result });
    this.uploadSoon();
  }

  protected tell(event: keyof E, ...args: unknown[]): void {
    for (const listener of (this.listeners[event] ?? []) as unknown as ((...a: unknown[]) => void)[]) {
      try { listener(...args); } catch (e) { if (event !== 'error') this.fail(e); }
    }
  }

  protected fail(e: unknown): void { this.tell('error', e instanceof Error ? e : new Error(String(e))); }

  protected isQueued(): boolean {
    const u = this.up;
    return this.records.length > 0 || u.reported !== undefined || u.info !== undefined || u.active !== undefined ||
      u.logs.length + u.events.length + u.results.length + u.firmware.length > 0;
  }

  /** Moves what is queued into the body of a request. Returns how many lines that are. */
  protected fill(body: JsonObject, most: number, offset: number | null): number {
    const u = this.up;
    const records = this.records.splice(0, most);
    if (records.length > 0) {
      const channels: { [channel: string]: Json[] } = {};
      for (const r of records) {
        (channels[r.channel] ??= []).push('time' in r.record || offset === null ? r.record : { ...r.record, time: r.at + offset });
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
    return records.length + lines.logs.length + lines.events.length + lines.results.length;
  }

  protected down(j: JsonObject): void {
    const desired = j.desired as unknown as Versioned | undefined;
    const config = j.config as unknown as Versioned | undefined;
    if (desired) { this.desired = desired.value; this.have.desired = desired.version; this.tell('desired', desired.value, desired.version); }
    if (config) { this.config = config.value; this.have.config = config.version; this.tell('config', config.value, config.version); }
    const got = this.have.commands ?? -1;
    if (typeof j.last_command === 'number') this.have.commands = Math.max(got, j.last_command);
    // Handed over again after a lost answer: each command runs once.
    for (const c of (Array.isArray(j.commands) ? j.commands : []) as unknown as ReceivedCommand[]) if (Number(c.id) > got) void this.run(c);
  }

  private async run(command: ReceivedCommand): Promise<void> {
    const handler = this.handlers.get(command.name);
    if (!handler) { this.tell('command', command); return; }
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

/** A device that carries what others say, such as BLE or LoRa sensors that cannot reach the server themselves. */
import { ApiError } from '../core.js';
import type { Clock, JsonObject } from '../core.js';
import type { Carrier, Device } from './device.js';
import { Thing } from './thing.js';
import type { ThingEvents } from './thing.js';

const HERE_MS = 60_000;

/** One device behind a gateway. Like a Device: `send`, `report`, `event`, `log`, `on`, `onCommand`. */
export class Child extends Thing<ThingEvents> {
  /** The name the server gave, after the first time it went up. */
  name: string | null = null;
  protected readonly clock: Clock;
  private heardAt = 0;
  /** Heard since it was named to the server. */
  private news = true;

  /** @internal */
  constructor(private readonly device: Device, clock: Clock, private readonly most: number, readonly hardwareId: string, readonly hardware?: string) {
    super();
    this.clock = clock;
    this.heard();
  }

  /** The child is there, with nothing to send. Instructions for it come for a minute after it was heard. */
  heard(): void { this.heardAt = this.clock.now(); this.news = true; }

  /** Sends a record to a channel. Its time is now, when it was heard, unless it has a `time`. */
  override send(channel: string, record: JsonObject): void { this.heard(); super.send(channel, record); }
  override report(state: JsonObject): void { this.heard(); super.report(state); }

  protected recordsKept(): number { return this.most; }
  protected uploadSoon(): void { this.device.uploadSoon(); }

  /** @internal */
  queued(): boolean { return this.isQueued(); }

  /** What goes into the request; null when it says nothing: to name it would keep it online. @internal */
  part(most: number, offset: number | null): { body: JsonObject; count: number } | null {
    const up = most > 0 && this.isQueued();
    if (!up && !this.news && this.clock.now() - this.heardAt > HERE_MS) return null;
    this.news = false;
    const body: JsonObject = {};
    const count = up ? this.fill(body, most, offset) : 0;
    if (this.hardware) body.hardware = this.hardware;
    if (Object.keys(this.have).length > 0) body.have = { ...this.have };
    return { body, count };
  }

  /** @internal */
  answered(j: JsonObject): void {
    if (j.error !== undefined) { this.fail(new ApiError(0, String(j.error), String(j.message ?? j.error))); return; }
    this.name = String(j.device);
    this.down(j);
  }
}

/**
 * Carries children over the syncs of a device, whose profile has to be a gateway (its communication, on the screen).
 * Each child is a device of its own on the server, and online for as long as you hear it.
 */
export class Gateway implements Carrier {
  readonly children = new Map<string, Child>();

  /** `maxRecords`: how many each child keeps while there is no connection (default 1000). */
  constructor(private readonly device: Device, private readonly options: { maxRecords?: number } = {}) {
    device.gateway = this;
  }

  /** The child with this hardware ID, for example the address of its radio. Always the same object. */
  child(hardwareId: string, hardware?: string): Child {
    let child = this.children.get(hardwareId);
    if (!child) {
      child = new Child(this.device, this.device.clock, this.options.maxRecords ?? 1000, hardwareId, hardware);
      this.children.set(hardwareId, child);
    }
    return child;
  }

  /** Stops carrying it. It stays on the server. */
  forget(hardwareId: string): void { this.children.delete(hardwareId); }

  /** @internal */
  queued(): boolean { return [...this.children.values()].some((c) => c.queued()); }

  /** @internal */
  fill(body: JsonObject, most: number, offset: number | null): number {
    let count = 0;
    const children: JsonObject = {};
    for (const [hardwareId, child] of this.children) {
      const part = child.part(most - count, offset);
      if (!part) continue;
      children[hardwareId] = part.body;
      count += part.count;
    }
    if (Object.keys(children).length > 0) body.children = children;
    return count;
  }

  /** @internal */
  answered(children: JsonObject): void {
    for (const [hardwareId, j] of Object.entries(children)) this.children.get(hardwareId)?.answered(j as JsonObject);
  }
}

import type { Database } from "../db";
import type { StreamEvents, VesselTick } from "../shared/api";

// The replay clock (FR-025): data time runs `speed` times faster than the wall clock over the
// recorded range, and starts over at the end. Each viewer has their own: a speed change
// re-anchors it at the current data time, so the clock never jumps.

export const SPEEDS = [1, 10, 60, 300] as const;
export type Speed = (typeof SPEEDS)[number];

export interface Range {
  start: number;
  end: number;
}

export class ReplayClock {
  private anchorData: number;
  private anchorWall: number;

  constructor(
    readonly range: Range,
    private rate: Speed = 60,
    at: number = range.start,
    private readonly wall: () => number = Date.now,
  ) {
    if (range.end <= range.start) throw new Error("the replay range is empty");
    this.anchorData = Math.min(Math.max(at, range.start), range.end);
    this.anchorWall = wall();
  }

  get speed(): Speed {
    return this.rate;
  }

  /** The data time now. */
  now(): number {
    const run = this.anchorData - this.range.start + (this.wall() - this.anchorWall) * this.rate;
    return this.range.start + (run % (this.range.end - this.range.start));
  }

  setSpeed(speed: Speed): void {
    const t = this.now();
    this.anchorData = t;
    this.anchorWall = this.wall();
    this.rate = speed;
  }
}

/** The time span of the recording in a database, or null if it has no positions. */
export function recordedRange(db: Database): Range | null {
  // Separate subqueries let SQLite seek to each end of positions_ts.
  const r = db.query<{ start: number | null; end: number | null }, []>(
    "SELECT (SELECT min(ts) FROM positions) AS start, (SELECT max(ts) FROM positions) AS end",
  ).get();
  return r?.start == null || r.end == null || r.end <= r.start ? null : { start: r.start, end: r.end };
}

/** A vessel not heard from in this long leaves the map; its gap mark stays. */
export const STALE_MS = 10 * 60_000;

interface Position {
  ts: number;
  mmsi: number;
  lat: number;
  lon: number;
  sog: number | null;
  cog: number | null;
}

function latest(db: Database, from: number, t: number): Position[] {
  // SQLite returns the other columns of the row that has the max(ts).
  return db.query<Position, [number, number]>(
    "SELECT mmsi, lat, lon, sog, cog, max(ts) AS ts FROM positions WHERE ts > ? AND ts <= ? GROUP BY mmsi ORDER BY mmsi",
  ).all(from, t);
}

function tick(p: Position): VesselTick {
  return [p.mmsi, Math.round(p.lat * 1e5) / 1e5, Math.round(p.lon * 1e5) / 1e5, p.sog, p.cog];
}

export function positionsAt(db: Database, t: number): VesselTick[] {
  return latest(db, t - STALE_MS, t).map(tick);
}

type Frame = { [K in "positions" | "delta"]: { event: K; data: StreamEvents[K] } }["positions" | "delta"];

/** Replay files are immutable. Live can get late commits or deletions, so refresh its whole window. */
export class PositionFrames {
  private at: number | null = null;
  // Refreshes can move the earliest expiry later, never earlier without a new fix.
  private nextExpiry = Infinity;
  private readonly fleet = new Map<number, { ts: number; row: VesselTick }>();

  constructor(private readonly db: Database, private readonly replay: boolean, private readonly delta: boolean) {}

  next(t: number): Frame {
    if (!this.replay && !this.delta) return { event: "positions", data: { t, vessels: positionsAt(this.db, t) } };
    const reset = this.at === null || t < this.at;
    if (reset) {
      this.fleet.clear();
      this.nextExpiry = Infinity;
    }
    const from = this.replay && !reset ? Math.max(this.at!, t - STALE_MS) : t - STALE_MS;
    const changed: VesselTick[] = [];
    const removed: number[] = [];
    const heard = this.replay ? null : new Set<number>();
    for (const p of latest(this.db, from, t)) {
      heard?.add(p.mmsi);
      this.nextExpiry = Math.min(this.nextExpiry, p.ts + STALE_MS);
      const prev = this.fleet.get(p.mmsi);
      const row = tick(p);
      if (prev) {
        prev.ts = p.ts;
        const old = prev.row;
        if (row[1] === old[1] && row[2] === old[2] && row[3] === old[3] && row[4] === old[4]) continue;
        prev.row = row;
      } else {
        this.fleet.set(p.mmsi, { ts: p.ts, row });
      }
      if (this.delta) changed.push(row);
    }
    if (heard || t >= this.nextExpiry) {
      this.nextExpiry = Infinity;
      for (const id of this.fleet.keys()) {
        const p = this.fleet.get(id)!;
        if (p.ts <= t - STALE_MS || (heard && !heard.has(id))) {
          this.fleet.delete(id);
          removed.push(id);
        } else {
          this.nextExpiry = Math.min(this.nextExpiry, p.ts + STALE_MS);
        }
      }
    }
    this.at = t;
    if (this.delta && !reset && changed.length + removed.length < this.fleet.size) {
      return { event: "delta", data: { t, vessels: changed, removed } };
    }
    const vessels = Array.from(this.fleet.values(), (v) => v.row).sort((a, b) => a[0] - b[0]);
    return { event: "positions", data: { t, vessels } };
  }
}

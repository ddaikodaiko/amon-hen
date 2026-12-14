import type { Database } from "../db";
import type { Outage } from "../detect/exclusions";
import type { Fix } from "../detect/gaps";
import { Grid } from "../geo/grid";
import { distanceNm } from "../geo/haversine";

// Coverage in vessel-minutes (FR-004, R6). Each vessel's track is followed minute by minute,
// gaps included; a minute is expected when the vessel moves at more than 3 knots (then class A
// reports every 10 s and class B every 30 s, so every minute should have a message), and
// received when a position was stored in it. coverage = received / expected, per cell and UTC
// hour of the day, over the last 7 days.

const MIN = 60_000;
export const MIN_KNOTS = 3;
export const SAMPLE_MIN = 30;
export const WINDOW_MS = 7 * 24 * 60 * MIN;
/** Longer silences are not followed: the vessel may have left the region and come back. */
const MAX_FOLLOW_MS = 6 * 60 * MIN;

const DEFAULT_GRID = new Grid();

export interface Tally {
  expected: number;
  received: number;
}

/** cell_id * 24 + hour_utc */
const keyOf = (cell: number, ts: number) => cell * 24 + new Date(ts).getUTCHours();

type Point = Pick<Fix, "ts" | "lat" | "lon" | "sog">;

const knotsBetween = (a: Point, b: Point) => (b.ts > a.ts ? distanceNm(a, b) / ((b.ts - a.ts) / 3_600_000) : 0);

function inOutage(outages: readonly Outage[], minute: number): boolean {
  return outages.some((o) => o.start_ts <= minute && (o.end_ts === null || minute < o.end_ts));
}

// A fix only needs its successor to settle its minute and any silence that follows.
function counter(outages: readonly Outage[], grid: Grid, into: Map<number, Tally>) {
  const add = (lat: number, lon: number, minute: number, knots: number, received: boolean) => {
    if (knots <= MIN_KNOTS || inOutage(outages, minute)) return;
    const cell = grid.cellId(lat, lon);
    if (cell === null) return;
    const k = keyOf(cell, minute);
    const t = into.get(k) ?? { expected: 0, received: 0 };
    t.expected++;
    if (received) t.received++;
    into.set(k, t);
  };

  return (a: Point, first: boolean, b?: Point) => {
    const minute = Math.floor(a.ts / MIN) * MIN;
    if (first) add(a.lat, a.lon, minute, a.sog ?? (b ? knotsBetween(a, b) : 0), true);
    if (!b || b.ts < minute + 2 * MIN || b.ts - a.ts > MAX_FOLLOW_MS) return;
    const knots = knotsBetween(a, b);
    if (knots <= MIN_KNOTS) return;
    // Place silent minutes on the straight line at their midpoint.
    for (let m = minute + MIN; m < Math.floor(b.ts / MIN) * MIN; m += MIN) {
      const f = (m + MIN / 2 - a.ts) / (b.ts - a.ts);
      add(a.lat + (b.lat - a.lat) * f, a.lon + (b.lon - a.lon) * f, m, knots, false);
    }
  };
}

export function vesselMinutes(
  fixes: Iterable<Point>,
  outages: readonly Outage[],
  grid: Grid,
  into: Map<number, Tally> = new Map(),
): Map<number, Tally> {
  const count = counter(outages, grid, into);
  let prev: Point | undefined;
  let first = true;
  for (const fix of fixes) {
    if (prev) count(prev, first, fix);
    first = !prev || Math.floor(prev.ts / MIN) !== Math.floor(fix.ts / MIN);
    prev = fix;
  }
  if (prev) count(prev, first);
  return into;
}

export interface CoverageOptions {
  grid?: Grid;
}

function windowTallies(db: Database, from: number, to: number, grid: Grid, mmsi?: number): Map<number, Tally> {
  const outages = db
    .query<Outage, [number, number]>("SELECT start_ts, end_ts FROM outages WHERE start_ts < ? AND (end_ts IS NULL OR end_ts > ?)")
    .all(to, from);
  if (mmsi !== undefined) {
    const fixes = db.query<Point, [number, number, number]>(
      "SELECT ts, lat, lon, sog FROM positions WHERE mmsi = ? AND ts >= ? AND ts < ? ORDER BY ts",
    ).iterate(mmsi, from, to);
    return vesselMinutes(fixes, outages, grid);
  }

  // Walk the time index once, keeping only one pending fix per vessel.
  const tallies = new Map<number, Tally>();
  const count = counter(outages, grid, tallies);
  const pending = new Map<number, { fix: Point; first: boolean }>();
  const rows = db.query<Point & { mmsi: number }, [number, number]>(
    "SELECT mmsi, ts, lat, lon, sog FROM positions WHERE ts >= ? AND ts < ? ORDER BY ts",
  );
  for (const fix of rows.iterate(from, to)) {
    const prev = pending.get(fix.mmsi);
    if (prev) count(prev.fix, prev.first, fix);
    const first = !prev || Math.floor(prev.fix.ts / MIN) !== Math.floor(fix.ts / MIN);
    if (prev) {
      prev.fix = fix;
      prev.first = first;
    } else pending.set(fix.mmsi, { fix, first });
  }
  for (const { fix, first } of pending.values()) count(fix, first);
  return tallies;
}

/** Recomputes the `coverage` table over the 7 days before `windowEnd`. */
export function computeCoverage(db: Database, windowEnd: number, opts: CoverageOptions = {}): { cells: number } {
  const grid = opts.grid ?? DEFAULT_GRID;
  const from = windowEnd - WINDOW_MS;
  const tallies = windowTallies(db, from, windowEnd, grid);
  const insert = db.query(
    "INSERT INTO coverage (cell_id, hour_utc, expected_min, received_min, window_start, window_end) VALUES (?, ?, ?, ?, ?, ?)",
  );
  db.transaction(() => {
    db.run("DELETE FROM coverage");
    for (const [k, t] of tallies) insert.run(Math.floor(k / 24), k % 24, t.expected, t.received, from, windowEnd);
  }).immediate();
  return { cells: tallies.size };
}

export interface CellCoverage {
  cell_id: number;
  hour_utc: number;
  expected_min: number;
  received_min: number;
  /** Null when no vessel was expected there. */
  ratio: number | null;
  sample_ok: boolean;
}

/**
 * Coverage of the cell around (lat, lon) at that UTC hour, null outside the grid. With
 * `excludeMmsi`, without that vessel's own minutes, so that its gap is not evidence of poor
 * coverage (R6).
 */
export function coverageAt(
  db: Database,
  lat: number,
  lon: number,
  hourUtc: number,
  opts: CoverageOptions & { excludeMmsi?: number } = {},
): CellCoverage | null {
  return coverageAround(db, lat, lon, hourUtc, opts)?.cell ?? null;
}

/** The cell, as in coverageAt, and the up to 8 cells around it. */
export function coverageAround(
  db: Database,
  lat: number,
  lon: number,
  hourUtc: number,
  opts: CoverageOptions & { excludeMmsi?: number } = {},
): { cell: CellCoverage; neighbors: CellCoverage[]; window: { start: number; end: number } | null } | null {
  const grid = opts.grid ?? DEFAULT_GRID;
  const cell = grid.cellId(lat, lon);
  if (cell === null) return null;
  const window = db
    .query<{ start: number; end: number }, []>("SELECT window_start AS start, window_end AS end FROM coverage LIMIT 1")
    .get();
  const own =
    window !== null && opts.excludeMmsi !== undefined
      ? windowTallies(db, window.start, window.end, grid, opts.excludeMmsi)
      : new Map<number, Tally>();
  const row = db.query<Tally, [number, number]>(
    "SELECT expected_min AS expected, received_min AS received FROM coverage WHERE cell_id = ? AND hour_utc = ?",
  );
  const at = (id: number): CellCoverage => {
    const t = row.get(id, hourUtc);
    const mine = own.get(id * 24 + hourUtc);
    const expected = (t?.expected ?? 0) - (mine?.expected ?? 0);
    const received = (t?.received ?? 0) - (mine?.received ?? 0);
    return {
      cell_id: id,
      hour_utc: hourUtc,
      expected_min: expected,
      received_min: received,
      ratio: expected > 0 ? received / expected : null,
      sample_ok: expected >= SAMPLE_MIN,
    };
  };
  return { cell: at(cell), neighbors: grid.neighbors(cell).map(at), window };
}

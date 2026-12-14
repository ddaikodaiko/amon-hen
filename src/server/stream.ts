import { THRESHOLDS } from "../config";
import type { Database } from "../db";
import { flagOf } from "../geo/mid";
import { nearestPlace } from "../geo/places";
import { shipTypeLabel } from "../geo/ship-type";
import { PositionFrames, type Range, ReplayClock, recordedRange, SPEEDS, type Speed } from "../replay/clock";
import type { StreamEvents } from "../shared/api";
import { HttpError, type Route } from "./http";

// GET /api/stream (SSE). A session per connection gives the events of each tick; the route only
// sends them. In live and public the time is the clock's; in replay, the viewer's replay clock.

export type StreamEvent = { [K in keyof StreamEvents]: { event: K; data: StreamEvents[K] } }[keyof StreamEvents];

const MIN = 60_000;
/** Gap marks stay on the map this long. */
export const MARKS_MS = 24 * 60 * MIN;
/** Ticks look back this much too, for rows committed a moment after their timestamp. */
const OVERLAP_MS = 5_000;
/** Live: how often the open gaps on the map are checked for the vessel's return. */
const REOPEN_CHECK_MS = 15_000;

interface MarkRow {
  id: number;
  mmsi: number;
  lat: number;
  lon: number;
  gap_start: number;
  gap_end: number | null;
  name: string | null;
  ship_type: number | null;
}

const MARK_SELECT = `SELECT c.id, c.mmsi, c.start_lat AS lat, c.start_lon AS lon, c.gap_start, c.gap_end, v.name, v.ship_type`;
const MARK_FROM = "FROM candidates c JOIN vessels v ON v.mmsi = c.mmsi";

function markEvent({ ship_type, ...r }: MarkRow): StreamEvent {
  const data: StreamEvents["candidate"] = { ...r, flag: flagOf(r.mmsi), type_label: shipTypeLabel(ship_type), near: nearestPlace(r.lat, r.lon) };
  return { event: "candidate", data };
}

/**
 * When things become visible. Live: when they were written. Replay: when they would have been,
 * from the data: the detector flags a gap at its threshold, and the agent investigates when the
 * vessel reappears or at 6 h.
 */
interface Timing {
  seen: string;
  ready: string;
}
const LIVE: Timing = { seen: "c.created_at", ready: "d.created_at" };
const REPLAY: Timing = {
  seen: `c.gap_start + CASE c.ais_class WHEN 'A' THEN ${THRESHOLDS.gapClassAMs} ELSE ${THRESHOLDS.gapClassBMs} END`,
  ready: `coalesce(c.gap_end, c.gap_start + ${THRESHOLDS.triggerMs})`,
};

// Read an hour ahead on immutable recordings. Keep SQL order even when class A
// and B gaps appear in a different order than their start times.
class ReplayWindow<T> {
  private start = Infinity;
  private end = -Infinity;
  private rows: (T & { visible: number })[] = [];

  between(from: number, to: number, load: (to: number) => (T & { visible: number })[]): T[] {
    if (from < this.start || to > this.end) {
      this.end = to + 60 * MIN;
      this.rows = load(this.end);
    }
    const result: T[] = [];
    for (const row of this.rows) {
      if (row.visible > from && row.visible <= to) {
        const { visible, ...data } = row;
        result.push(data as T);
      }
    }
    // After the initial snapshot retain only the upcoming hour.
    if (result.length) this.rows = this.rows.filter((row) => row.visible > to);
    this.start = to;
    return result;
  }
}

export class StreamSession {
  private readonly upcomingMarks = new ReplayWindow<MarkRow>();
  private readonly upcomingVerdicts = new ReplayWindow<StreamEvents["dossier"]>();
  private readonly frames: PositionFrames;
  private prev: number | null = null;
  private minute: number | null = null;
  private sentMarks = new Set<number>();
  /** Live: marks sent while the vessel was still silent, to send again when it is back. */
  private readonly openMarks = new Set<number>();
  private checkedOpen = 0;
  private sentVerdicts = new Set<string>();

  constructor(
    private readonly db: Database,
    private readonly mode: StreamEvents["hello"]["mode"],
    private readonly time: () => number,
    private readonly replay: ReplayClock | null = null,
    delta = false,
  ) {
    this.frames = new PositionFrames(db, replay !== null, delta);
  }

  private get timing(): Timing {
    return this.replay === null ? LIVE : REPLAY;
  }

  open(): StreamEvent[] {
    const t = this.time();
    const hello: StreamEvent = {
      event: "hello",
      data: { mode: this.mode, t, range: this.replay?.range ?? null, speed: this.replay?.speed ?? null },
    };
    return [hello, ...this.snapshot(t)];
  }

  tick(): StreamEvent[] {
    const t = this.time();
    const out: StreamEvent[] = [];
    if (this.prev !== null && t < this.prev) {
      // The replay started over.
      this.sentMarks.clear();
      this.openMarks.clear();
      this.sentVerdicts.clear();
      this.minute = null;
      out.push({ event: "reset", data: { t } }, ...this.snapshot(t));
    } else {
      const from = (this.prev ?? t) - (this.replay ? 0 : OVERLAP_MS);
      out.push(...this.marks(from, t), ...this.closed(t), ...this.verdicts(from, t));
      this.prev = t;
    }
    out.push(this.frames.next(t));
    out.push(...this.health(t));
    return out;
  }

  private snapshot(t: number): StreamEvent[] {
    this.prev = t;
    this.checkedOpen = t;
    return [...this.marks(t - MARKS_MS, t), ...this.verdicts(t - MARKS_MS - THRESHOLDS.triggerMs, t)];
  }

  private marks(from: number, to: number): StreamEvent[] {
    const load = (end: number) => this.db.query<MarkRow & { visible: number }, [number, number]>(
      `${MARK_SELECT}, ${this.timing.seen} AS visible ${MARK_FROM}
       WHERE c.state NOT IN ('detected', 'discarded') AND visible > ? AND visible <= ? ORDER BY c.gap_start`,
    ).all(from, end);
    if (this.replay) return this.upcomingMarks.between(from, to, load).map(markEvent);
    // Only IDs in the overlap can be returned by the next live query.
    const recent = new Set<number>();
    const rows: MarkRow[] = [];
    for (const { visible, ...row } of load(to)) {
      if (visible > to - OVERLAP_MS) recent.add(row.id);
      if (this.sentMarks.has(row.id)) continue;
      if (row.gap_end === null) this.openMarks.add(row.id);
      rows.push(row);
    }
    this.sentMarks = recent;
    return rows.map(markEvent);
  }

  /** Live: the marks whose vessel has come back since they were sent, sent again with gap_end. */
  private closed(t: number): StreamEvent[] {
    if (this.openMarks.size === 0 || t - this.checkedOpen < REOPEN_CHECK_MS) return [];
    this.checkedOpen = t;
    const ids = [...this.openMarks];
    const rows = this.db
      .query<MarkRow, number[]>(`${MARK_SELECT} ${MARK_FROM} WHERE c.gap_end IS NOT NULL AND c.id IN (${ids.map(() => "?").join(", ")})`)
      .all(...ids);
    for (const r of rows) this.openMarks.delete(r.id);
    return rows.map(markEvent);
  }

  private verdicts(from: number, to: number): StreamEvent[] {
    // Replay shows the newest dossier; live, each new one as it is written.
    const newest = this.replay === null ? "" : "AND d.version = (SELECT max(version) FROM dossiers WHERE candidate_id = c.id)";
    const load = (end: number) => this.db.query<StreamEvents["dossier"] & { visible: number }, [number, number]>(
      `SELECT d.candidate_id, d.version, d.verdict, d.confidence, ${this.timing.ready} AS visible
       FROM dossiers d JOIN candidates c ON c.id = d.candidate_id
       WHERE visible > ? AND visible <= ? ${newest} ORDER BY visible`,
    ).all(from, end);
    if (this.replay) return this.upcomingVerdicts.between(from, to, load).map((data) => ({ event: "dossier", data }));
    const recent = new Set<string>();
    const rows: StreamEvents["dossier"][] = [];
    for (const { visible, ...row } of load(to)) {
      const key = `${row.candidate_id}:${row.version}`;
      if (visible > to - OVERLAP_MS) recent.add(key);
      if (!this.sentVerdicts.has(key)) rows.push(row);
    }
    this.sentVerdicts = recent;
    return rows.map((data) => ({ event: "dossier", data }));
  }

  private health(t: number): StreamEvent[] {
    const minute = Math.floor(t / MIN) * MIN - MIN;
    if (minute === this.minute) return [];
    this.minute = minute;
    const row = this.db
      .query<{ connected: number; msg_count: number }, [number]>("SELECT connected, msg_count FROM ingest_minutes WHERE minute_ts = ?")
      .get(minute);
    if (row === null) return [];
    return [{ event: "health", data: { minute, connected: row.connected === 1, msg_count: row.msg_count } }];
  }
}

export function encode(e: StreamEvent): string {
  return `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`;
}

function replayClock(db: Database, url: URL): ReplayClock {
  const range: Range | null = recordedRange(db);
  if (range === null) throw new HttpError(404, "no_recording", "this database has no positions to replay");
  const speed = Number(url.searchParams.get("speed") ?? "60");
  if (!SPEEDS.includes(speed as Speed)) throw new HttpError(400, "invalid_request", `speed must be one of ${SPEEDS.join(", ")}`);
  const at = url.searchParams.get("at");
  if (at !== null && !/^\d+$/.test(at)) throw new HttpError(400, "invalid_request", "at must be a time in UTC milliseconds");
  return new ReplayClock(range, speed as Speed, at === null ? range.start : Number(at));
}

export const TICK_MS = 1_000;

export const streamRoute: Route = {
  method: "GET",
  path: "/api/stream",
  handler: ({ req, url, app }) => {
    const clock = app.mode === "replay" ? replayClock(app.db, url) : null;
    const session = new StreamSession(app.db, app.mode, clock === null ? Date.now : () => clock.now(), clock, url.searchParams.get("delta") === "1");
    const bytes = new TextEncoder();
    let timer: ReturnType<typeof setInterval> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (events: StreamEvent[]) => {
          for (const e of events) controller.enqueue(bytes.encode(encode(e)));
        };
        send(session.open());
        timer = setInterval(() => {
          try {
            send(session.tick());
          } catch (err) {
            clearInterval(timer);
            controller.error(err);
          }
        }, TICK_MS);
        req.signal.addEventListener("abort", () => clearInterval(timer));
      },
      cancel() {
        clearInterval(timer);
      },
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
    });
  },
};

import { existsSync, readdirSync, createReadStream } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import type { Database } from "../db";
import type { ArchiveLine } from "./raw-archive";
import { closeMinutes, countMessage } from "./health";
import { parseMessage } from "./parse";
import { applyEvent, applyMessage } from "./pipeline";

export interface ImportRange {
  from?: number;
  to?: number;
}

export interface ImportStats {
  files: number;
  messages: number;
  stored: number;
  first: number | null;
  last: number | null;
}

/** Archive files in time order. In an hour, the .gz (earlier runs) goes before the plain file. */
export function archiveFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  for (const day of readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
    const names = readdirSync(join(root, day)).filter((n) => n.endsWith(".ndjson") || n.endsWith(".ndjson.gz"));
    names.sort((a, b) => a.slice(0, 2).localeCompare(b.slice(0, 2)) || (b.endsWith(".gz") ? 1 : 0) - (a.endsWith(".gz") ? 1 : 0));
    out.push(...names.map((n) => join(root, day, n)));
  }
  return out;
}

// Only skip canonical UTC hour files. Other archive names still get a per-line check.
function overlaps(path: string, from: number, to: number): boolean {
  const match = /(?:^|[/\\])(\d{4}-\d\d-\d\d)[/\\](\d\d)\.ndjson(?:\.gz)?$/.exec(path);
  if (!match) return true;
  const start = Date.parse(`${match[1]}T${match[2]}:00:00Z`);
  return !Number.isFinite(start) || (start < to && start + 3_600_000 > from);
}

/**
 * Replays archived messages through the live parser and storage rules. Use a dedicated
 * connection to an empty database. Each file commits atomically, including health.
 */
export async function importArchive(
  db: Database,
  root: string,
  range: ImportRange = {},
  onFile?: (path: string, stats: ImportStats) => void,
): Promise<ImportStats> {
  const stats: ImportStats = { files: 0, messages: 0, stored: 0, first: null, last: null };
  const from = range.from ?? Number.NEGATIVE_INFINITY;
  const to = range.to ?? Number.POSITIVE_INFINITY;
  let minute = -1;

  for (const path of archiveFiles(root)) {
    if (!overlaps(path, from, to)) continue;
    const bounded = range.from !== undefined || range.to !== undefined;
    const lastStored = new Map<number, number>();
    let pending = 0;
    function flush() {
      if (pending) countMessage(db, minute * 60_000, pending);
      pending = 0;
    }
    function consume(raw: string) {
      if (!raw) return;
      // RawArchive writes t first. Skip decoding out-of-window payloads, with
      // the normal parser as fallback for other field orders and formats.
      if (bounded && raw.startsWith('{"t":') && raw[18] === ",") {
        const ts = Number(raw.slice(5, 18));
        if (ts < from || ts >= to) return;
      }
      let line: ArchiveLine;
      try {
        line = JSON.parse(raw) as ArchiveLine;
      } catch {
        return; // a line cut by a crash
      }
      if (line.t < from || line.t >= to) return;
      const m = Math.floor(line.t / 60_000);
      if (m !== minute) {
        flush();
        closeMinutes(db, line.t);
        minute = m;
      }
      stats.first ??= line.t;
      stats.last = line.t;
      if ("m" in line) {
        const { topic, data } = line.m as { topic: string; data: unknown };
        stats.messages++;
        if (line.src !== "rest") pending++;
        const msg = parseMessage(topic, data, line.t);
        if (msg !== null && applyMessage(db, msg, lastStored)) stats.stored++;
      } else if (line.ev === "open" || line.ev === "close") {
        flush(); // preserve the final connection state, even in a short minute
        applyEvent(db, { kind: line.ev, ts: line.t });
      }
    }

    async function read(chunks: AsyncIterable<Buffer>) {
      const decoder = new TextDecoder();
      let tail = "";
      for await (const chunk of chunks) {
        const lines = (tail + decoder.decode(chunk, { stream: true })).split("\n");
        tail = lines.pop()!;
        for (const line of lines) consume(line);
      }
      consume(tail + decoder.decode());
    }

    db.run("BEGIN IMMEDIATE");
    try {
      const file = createReadStream(path);
      // createGunzip reads concatenated members left by restarts.
      if (path.endsWith(".gz")) await pipeline(file, createGunzip({ chunkSize: 65536 }), read);
      else await pipeline(file, read);
      flush();
      db.run("COMMIT");
    } catch (error) {
      if (db.inTransaction) db.run("ROLLBACK");
      throw error;
    }
    stats.files++;
    onFile?.(path, stats);
  }
  return stats;
}

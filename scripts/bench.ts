// Run each workload in a fresh process so peak RSS includes only that workload.
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, openReadOnly } from "../src/db";
import { importArchive } from "../src/ingest/import";
import { computeCoverage } from "../src/coverage/compute";
import { recordedRange, ReplayClock } from "../src/replay/clock";
import { runDetector } from "../src/detect/run";
import { record } from "../src/replay/record";
import { StreamSession, encode } from "../src/server/stream";

const [, , task, input, start] = process.argv;
const dir = mkdtempSync(join(tmpdir(), "amon-bench-"));
const path = join(dir, "work.sqlite");
async function measure<T>(fn: () => T): Promise<T> {
  const cpu = process.cpuUsage();
  const t = performance.now();
  const result = await fn();
  const elapsed = performance.now() - t;
  const { user, system } = process.cpuUsage(cpu);
  console.log(JSON.stringify({ task, ms: +elapsed.toFixed(2), cpuMs: (user + system) / 1000,
    peakKiB: process.resourceUsage().maxRSS, result }));
  return result;
}
try {
  if (task === "assets") {
    const { staticAsset } = await import("../src/server/static");
    const files = ["data/land.geojson", ...new Bun.Glob("panel/build/_app/immutable/**/*").scanSync(".")];
    if (files.length === 1) throw new Error("build the panel before measuring assets");
    const req = new Request("http://localhost", { headers: { "accept-encoding": "gzip" } });
    for (const phase of ["cold", "warm"]) {
      await measure(async () => {
        let bytes = 0;
        let raw = 0;
        for (const path of files) {
          const res = await staticAsset(req, path, "public");
          bytes += (await res.bytes()).length;
          raw += Bun.file(path).size;
        }
        return { phase, files: files.length, raw, bytes };
      });
    }
  } else if (task === "import" || task === "minute") {
    const db = openDb(path);
    const from = Date.parse(start ?? "");
    if (task === "minute" && !Number.isFinite(from)) throw new Error("minute needs an ISO start");
    const stats = await measure(() => importArchive(db, input ?? "data/raw", task === "minute" ? { from, to: from + 60000 } : {}));
    if (stats.messages === 0) throw new Error("no archive messages in the requested window");
    db.close();
    console.log("database bytes", statSync(path).size);
  } else {
    const source = openReadOnly(input ?? "data/vigia.sqlite");
    const range = recordedRange(source);
    if (!range) throw new Error("no recording to benchmark");
    if (task === "range") {
      await measure(() => {
        for (let i = 0; i < 99; i++) recordedRange(source);
        return recordedRange(source);
      });
    } else if (task === "record" || task === "coverage" || task === "detect") {
      source.run("VACUUM INTO ?", [path]);
      const db = openDb(path);
      if (task === "detect") {
        db.run("PRAGMA foreign_keys=OFF");
        db.run("DELETE FROM candidates; DELETE FROM meta WHERE key='detect_scanned_until'");
        await measure(() => runDetector(db, range.end + 1));
      } else if (task === "coverage") await measure(() => computeCoverage(db, range.end + 1));
      else await measure(() => record(db, { from: range.start, to: range.end + 1, kind: "demo", out: join(dir, "demo.sqlite") }));
      db.close();
    } else {
      const rate = Number(task);
      if (rate !== 1 && rate !== 10 && rate !== 60 && rate !== 300) throw new Error("choose 1, 10, 60, 300, assets, range, coverage, detect, record, import or minute");
      if (start && !Number.isFinite(Date.parse(start))) throw new Error("invalid replay start");
      let wall = 0;
      const clock = new ReplayClock(range, rate, start ? Date.parse(start) : range.start, () => wall);
      const session = new StreamSession(source, "replay", () => clock.now(), clock, true);
      await measure(() => {
        let bytes = 0;
        for (let i = 0; i <= 600; i++, wall += 1000) {
          for (const e of i ? session.tick() : session.open()) bytes += Buffer.byteLength(encode(e));
        }
        return { bytes };
      });
    }
    source.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

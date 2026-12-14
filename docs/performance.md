# Amon Hen performance

The local recording spans 19–20 October 2026. Its 16 archive files contain 1,144,083 messages. The database holds 129,227 positions from 573 vessels. The busiest recorded hour had 18,227 stored positions. Replay tests start during a busy period at 08:20 UTC on 20 October. At high speeds the same 600 ticks also traverse gaps in reception and, at 300×, wrap around the recording.

## Measurements

Medians of three fresh Bun 1.3.12 processes per workload on the same Linux machine, comparing commit `e3d7683` with these changes. Time is elapsed processing time. CPU sums user and system time across threads. Peak RSS includes Bun, loaded modules and setup. The timer excludes opening the original database and preparing a temporary copy. These are local results with a warm filesystem cache. They exclude LLM inference, network latency, the browser and the live MQTT service.

| Workload | Elapsed ms before → after | Speedup | CPU ms before → after | Peak MiB before → after |
|---|---:|---:|---:|---:|
| Recording time bounds, 100 calls | 1,339.7 → 1.01 | 1,326× | 1,331.1 → 1.35 | 83.7 → 82.4 |
| 600 replay ticks at 1× | 1,782.5 → 29.1 | 61.4× | 1,788.7 → 44.8 | 123.1 → 91.6 |
| 600 ticks at 10× | 1,689.1 → 86.0 | 19.7× | 1,708.6 → 100.7 | 124.1 → 101.5 |
| 600 ticks at 60× | 1,005.3 → 182.8 | 5.5× | 1,036.4 → 211.7 | 118.6 → 112.1 |
| 600 ticks at 300× | 738.3 → 341.4 | 2.2× | 750.5 → 370.3 | 108.4 → 115.1 |
| Recompute coverage | 527.8 → 155.6 | 3.4× | 576.1 → 243.7 | 116.2 → 118.7 |
| Detect gaps from scratch | 646.2 → 190.2 | 3.4× | 696.9 → 231.4 | 142.1 → 116.1 |
| Export demo | 710.6 → 523.5 | 1.36× | 706.1 → 518.0 | 92.0 → 94.5 |
| Import one minute | 2,532.8 → 142.0 | 17.8× | 2,711.2 → 281.5 | 503.6 → 132.7 |
| Import all files | 7,747.1 → 3,806.7 | 2.04× | 8,095.9 → 4,988.8 | 399.2 → 138.8 |

Only the indexed bounds lookup exceeded 100×. That microbenchmark measures a very small part of opening a replay. The project-wide 99.9% resource targets remain unmet. Peak memory rose for 300× replay, coverage and export. The replay clock still sends one update per second.

| Payload or file | Bytes before | Bytes after | Reduction |
|---|---:|---:|---:|
| 1× replay | 9,151,480 | 176,311 | 98.1% |
| 10× replay | 8,760,984 | 1,100,460 | 87.4% |
| 60× replay | 4,829,039 | 2,418,656 | 49.9% |
| 300× replay | 2,946,007 | 2,622,302 | 11.0% |
| Built immutable assets and land GeoJSON, identity vs gzip | 2,471,824 | 669,740 | 72.9% |
| Demo SQLite file | 10,076,160 | 8,105,984 | 19.6% |
| Full import SQLite file | 12,238,848 | 12,238,848 | 0% |

Replay bytes include the opening events and all UTF-8 SSE framing, excluding HTTP and transport overhead. The assets row compares both encodings of the same build across all 37 files. A visit can use a subset. Serving the set took 57.9 ms cold and 0.97 ms warm in process. Compressed bodies use up to 2 MiB of cache. The original archive is untouched.

## What changed

- SQLite seeks separately to the first and last timestamp. Replay reads new positions since the previous tick, expires stale vessels and reads an hour ahead for marks and verdicts. Use replay with a fixed recording. Live and public modes refresh the full position window to pick up late commits and deletions.
- The panel opts into `/api/stream?delta=1`. A `positions` event replaces the fleet. A `delta` carries the time, changed vessels and removed MMSIs. The server sends a fresh snapshot after a loop and when changes are dense. Existing clients still receive full snapshots by default. Faster playback leaves fewer unchanged rows to omit.
- Archive import streams gzip members and plain text, skips unrelated UTC hours and batches health counts before connection changes and minute boundaries. The internal `importArchive` function is now asynchronous and needs a dedicated connection. File counts and progress callbacks cover files read. The CLI flags are unchanged.
- Detection and coverage scan in time order. Port bounds reject distant points before checking polygon edges. Demo exports keep the first fix per minute in a time-ordered SQLite primary key. Use these compact exports for read-only replay. Live and evaluation databases keep the original schema.

## Reproduce

Run from the repository root with the local recording available. Substitute a time within your own recording if needed. The script opens the source read-only and uses disposable databases for writes. Raw recordings are ignored by Git.

```sh
bun run check
(cd panel && bun run check && bun run build)
for run in 1 2 3; do
  for job in range 1 10 60 300 coverage detect record; do
    bun scripts/bench.ts "$job" data/vigia.sqlite 2026-10-20T08:20:00Z
  done
  bun scripts/bench.ts minute data/raw 2026-10-20T08:20:00Z
  bun scripts/bench.ts import data/raw
  bun scripts/bench.ts assets
done
```

For baseline timings, copy the benchmark script into a separate checkout of the baseline with its dependencies and use absolute paths to the same input files. Omit the assets job there. The original stream ignores the extra delta argument.

During verification, the original and updated code produced matching row counts and bidirectional SQLite comparisons for imported vessels, positions, health, outages and metadata, 6,684 coverage rows, 1,394 detected candidates and the demo's 91,902 positions plus its case and supporting data. The SHA-256 digests of the serialized event sequences matched across 2,400 ticks after rebuilding snapshots from deltas. All 37 assets decoded identically. Automated tests cover the fleet reconstruction and payload budget, archive boundaries, gzip corruption and rollback, demo integrity and HTTP compression.

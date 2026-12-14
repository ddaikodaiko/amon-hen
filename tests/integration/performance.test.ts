import { expect, test } from "bun:test";
import { Fleet } from "../../panel/src/lib/map/fleet";
import { openDb } from "../../src/db";
import { PositionFrames, positionsAt, recordedRange, STALE_MS } from "../../src/replay/clock";
import { encode } from "../../src/server/stream";

function recording() {
  const db = openDb(":memory:");
  const vessel = db.query("INSERT INTO vessels (mmsi, flag_mid, updated_at) VALUES (?, 230, 0)");
  const fix = db.query("INSERT INTO positions (mmsi, ts, lat, lon, sog, cog) VALUES (?, ?, ?, 24.9, NULL, 90)");
  for (let id = 1; id <= 100; id++) {
    vessel.run(id);
    fix.run(id, 1000, 60.123456);
    if (id > 1) fix.run(id, 31000, id === 2 ? 60.2 : 60.123456);
  }
  return db;
}

test("delta replay preserves every map frame across unchanged fixes, expiry, seeks and loops", () => {
  const db = recording();
  const frames = new PositionFrames(db, true, true);
  const fleet = new Fleet();
  let bytes = 0;
  let full = 0;
  for (let t = 1000; t <= 61000; t += 1000) {
    const frame = frames.next(t);
    const vessels = positionsAt(db, t);
    expect(fleet.apply(frame.data)).toEqual(vessels);
    bytes += Buffer.byteLength(encode(frame));
    full += Buffer.byteLength(encode({ event: "positions", data: { t, vessels } }));
  }
  expect(bytes).toBeLessThan(full / 10);
  const expiry = frames.next(1000 + STALE_MS);
  expect(expiry).toEqual({ event: "delta", data: { t: 1000 + STALE_MS, vessels: [], removed: [1] } });
  expect(fleet.apply(expiry.data)).toEqual(positionsAt(db, 1000 + STALE_MS));
  for (const t of [2 * STALE_MS, 1000, 31000, 0]) {
    expect(fleet.apply(frames.next(t).data)).toEqual(positionsAt(db, t));
  }
  db.close();
});

test("live delta refreshes late arrivals and deletions", () => {
  const db = recording();
  const frames = new PositionFrames(db, false, true);
  const fleet = new Fleet();
  fleet.apply(frames.next(10000).data);
  db.run("UPDATE positions SET lat = 61 WHERE mmsi = 3");
  db.run("DELETE FROM positions WHERE mmsi = 4");
  expect(fleet.apply(frames.next(11000).data)).toEqual(positionsAt(db, 11000));
  db.close();
});

test("recording endpoints reflect deletions without stale cached values", () => {
  const db = recording();
  expect(recordedRange(db)).toEqual({ start: 1000, end: 31000 });
  db.run("DELETE FROM positions WHERE ts = 1000");
  expect(recordedRange(db)).toBeNull();
  db.close();
});

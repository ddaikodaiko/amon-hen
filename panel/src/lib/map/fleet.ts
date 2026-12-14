import type { StreamEvents, VesselTick } from "../api.ts";

/** Each connection begins with a snapshot. Later snapshots also replace the whole fleet. */
export class Fleet {
  private readonly rows = new Map<number, VesselTick>();
  private sorted: VesselTick[] = [];

  apply(frame: StreamEvents["positions"] | StreamEvents["delta"]): VesselTick[] {
    if ("removed" in frame) {
      if (!frame.removed.length && !frame.vessels.length) return this.sorted;
      for (const id of frame.removed) this.rows.delete(id);
    } else {
      this.rows.clear();
    }
    for (const row of frame.vessels) this.rows.set(row[0], row);
    this.sorted = "removed" in frame ? [...this.rows.values()].sort((a, b) => a[0] - b[0]) : frame.vessels;
    return this.sorted;
  }
}

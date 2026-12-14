import { THRESHOLDS } from "../config";
import type { AisClass } from "../ingest/parse";

// Silences in one vessel's stored positions (FR-005, R8). Pure: no database, no clock.

export interface Fix {
  ts: number;
  lat: number;
  lon: number;
  sog: number | null;
  cog: number | null;
  nav_status: number | null;
}

export interface Gap {
  /** Last fix before the silence. */
  start: Fix;
  /** First fix after it; null while the vessel is still silent at the horizon. */
  end: Fix | null;
}

export function thresholdFor(cls: AisClass): number {
  return cls === "A" ? THRESHOLDS.gapClassAMs : THRESHOLDS.gapClassBMs;
}

/** Silences include the exact threshold, regardless of navigation status. */
export class GapScan {
  private readonly gaps: Gap[] = [];

  constructor(private readonly threshold: number, private last: Fix | null = null) {}

  push(fix: Fix): void {
    if (this.last && fix.ts - this.last.ts >= this.threshold) this.gaps.push({ start: this.last, end: fix });
    this.last = fix;
  }

  finish(horizon: number): Gap[] {
    if (this.last && horizon - this.last.ts >= this.threshold) this.gaps.push({ start: this.last, end: null });
    this.last = null;
    return this.gaps;
  }
}

export function findGaps(fixes: readonly Fix[], thresholdMs: number, horizon: number): Gap[] {
  const scan = new GapScan(thresholdMs);
  for (const fix of fixes) scan.push(fix);
  return scan.finish(horizon);
}

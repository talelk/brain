/** The types of measured.mjs, which the bench and its tests read. */
export interface Idle { rssMb: Record<string, number>; totalRssMb: number; cpuPercent: number }
export interface Measured {
  empty?: Idle;
  /** The seeded installation while its reading thread is alive, and once it has ended. */
  reading?: Idle;
  seeded?: Idle;
  sandboxesStarted?: number;
  suspended?: number;
  queryP95Ms?: Record<string, number>;
  commandP95Ms?: Record<string, number>;
  settleP95Ms?: number;
  /** Claims with many attempts queued. */
  claims?: { queuedP95Ms: number; routedColdMs: number; planStallMs: number };
  screens?: { audit: ReadonlyArray<{ screen: string; headingMs: number; kilobytes: number; requests: number }>; slow: ReadonlyArray<{ screen: string; headingMs: number; kilobytes: number; requests: number }>; villageCpuPercent: number };
}
export declare function measuredLines(measured: Measured, budget: { installation: Record<string, number>; screens: Record<string, number> }, tolerance?: number): Array<{ ok: boolean; text: string }>;

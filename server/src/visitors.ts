import type { DbFile, Store } from "./store.js";

/** Small enough that rewriting the newest file on each save is cheap. */
const SEGMENT_BYTES = 256 * 1024;
const SEGMENT_RE = /^visitors-(\d+)\.json$/;

/** Array form on disk: repeating nine key names per row would double the size. */
type Row = [
  endedAt: number,
  tunnel: string,
  ip: string,
  method: string,
  path: string,
  agent: string,
  durationMs: number,
  bytesIn: number,
  bytesOut: number,
];

interface Segment {
  rows: Row[];
}

export interface Visit {
  /** Public address of the tunnel, e.g. https://app.tun.example.com */
  tunnel: string;
  ip: string;
  /** Empty for raw TCP. */
  method: string;
  path: string;
  userAgent: string;
  durationMs: number;
  /** Visitor to device. */
  bytesIn: number;
  /** Device to visitor. */
  bytesOut: number;
}

export interface VisitQuery {
  tunnel?: string;
  text?: string;
  /** Cursor from a previous page. */
  before?: string;
  limit: number;
}

/**
 * Recent visitors, newest kept. Split over several files so a save rewrites one small file
 * rather than the whole log, and so old entries go by deleting a file.
 */
export class VisitorLog {
  private segments: Array<{ n: number; file: DbFile<Segment>; bytes: number }> = [];

  private constructor(
    private readonly store: Store,
    private readonly maxBytes: number,
  ) {}

  static memory(store: Store, maxBytes: number): VisitorLog {
    return new VisitorLog(store, maxBytes);
  }

  static async open(store: Store, maxBytes: number): Promise<VisitorLog> {
    const log = new VisitorLog(store, maxBytes);
    const numbers = store
      .names()
      .map((n) => SEGMENT_RE.exec(n)?.[1])
      .filter((n): n is string => n !== undefined)
      .map(Number)
      .sort((a, b) => a - b);
    for (const n of numbers) {
      const file = await store.load<Segment>(`visitors-${n}.json`, { rows: [] });
      if (!Array.isArray(file.data.rows)) file.data = { rows: [] };
      log.segments.push({ n, file, bytes: file.bytes });
    }
    log.enforceLimit();
    return log;
  }

  add(v: Visit): void {
    const row: Row = [
      Date.now(), v.tunnel, v.ip, v.method, v.path, v.userAgent, v.durationMs, v.bytesIn, v.bytesOut,
    ];
    const size = Buffer.byteLength(JSON.stringify(row)) + 1;
    let last = this.segments.at(-1);
    if (!last || last.bytes + size > SEGMENT_BYTES) {
      if (last) void last.file.save();
      const n = (last?.n ?? 0) + 1;
      last = { n, file: this.store.file<Segment>(`visitors-${n}.json`, { rows: [] }), bytes: 12 };
      this.segments.push(last);
      this.enforceLimit();
    }
    last.file.data.rows.push(row);
    last.file.touch();
    last.bytes += size;
  }

  private enforceLimit(): void {
    // The newest segment may still grow to its full size, so leave room for that.
    while (this.segments.length > 1 && this.bytes - this.segments.at(-1)!.bytes + SEGMENT_BYTES > this.maxBytes) {
      void this.segments.shift()!.file.remove();
    }
  }

  get bytes(): number {
    return this.segments.reduce((sum, s) => sum + s.bytes, 0);
  }

  get count(): number {
    return this.segments.reduce((sum, s) => sum + s.file.data.rows.length, 0);
  }

  query(q: VisitQuery): { visits: Array<Visit & { id: string; at: number }>; next: string | null } {
    const [beforeSeg, beforeRow] = (q.before ?? "").split(".").map(Number);
    const text = q.text?.toLowerCase();
    const visits: Array<Visit & { id: string; at: number }> = [];

    for (let s = this.segments.length - 1; s >= 0; s--) {
      const { n, file } = this.segments[s]!;
      if (q.before && n > beforeSeg!) continue;
      const rows = file.data.rows;
      const from = q.before && n === beforeSeg ? Math.min(beforeRow!, rows.length) - 1 : rows.length - 1;
      for (let i = from; i >= 0; i--) {
        const r = rows[i]!;
        if (q.tunnel && r[1] !== q.tunnel) continue;
        if (text && !`${r[2]} ${r[3]} ${r[4]} ${r[5]}`.toLowerCase().includes(text)) continue;
        if (visits.length === q.limit) return { visits, next: visits.at(-1)!.id };
        visits.push({
          id: `${n}.${i}`, at: r[0], tunnel: r[1], ip: r[2], method: r[3], path: r[4],
          userAgent: r[5], durationMs: r[6], bytesIn: r[7], bytesOut: r[8],
        });
      }
    }
    return { visits, next: null };
  }

  /** Every tunnel address that appears, for the filter menu. */
  tunnels(): string[] {
    const seen = new Set<string>();
    for (const s of this.segments) for (const r of s.file.data.rows) seen.add(r[1]);
    return [...seen].sort();
  }

  async clear(): Promise<void> {
    const old = this.segments;
    // Keep counting up, so a cursor from before the clear can never match new rows.
    const n = (old.at(-1)?.n ?? 0) + 1;
    this.segments = [
      { n, file: this.store.file<Segment>(`visitors-${n}.json`, { rows: [] }), bytes: 12 },
    ];
    await Promise.all(old.map((s) => s.file.remove()));
  }

  async save(): Promise<void> {
    await Promise.all(this.segments.map((s) => s.file.save()));
  }
}

/** Method, path and browser from a raw request head. Everything here is visitor-controlled. */
export function describeRequest(head: string): { method: string; path: string; userAgent: string; realIp: string } {
  const lines = head.split("\r\n");
  const [method = "", target = ""] = (lines[0] ?? "").split(" ");
  let userAgent = "";
  let realIp = "";
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    if (name === "user-agent") userAgent = line.slice(colon + 1).trim();
    else if (name === "x-real-ip") realIp = line.slice(colon + 1).trim();
  }
  const printable = (s: string, max: number) => s.replace(/[^\x20-\x7e]/g, "").slice(0, max);
  return {
    method: printable(method, 16),
    // Query strings routinely carry tokens and personal data, so they are never stored.
    path: printable(target.split(/[?#]/)[0]!, 300),
    userAgent: printable(userAgent, 200),
    realIp,
  };
}

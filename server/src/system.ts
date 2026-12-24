import { readFile, statfs } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";

const SAMPLE_MS = 5_000;

/** Anything this machine cannot tell cheaply, and without extra rights, is null. */
export interface SystemStats {
  platform: NodeJS.Platform;
  cores: number;
  /** 0 to 1, over the last few seconds. */
  cpu: number | null;
  memUsed: number;
  memTotal: number;
  diskUsed: number | null;
  diskTotal: number | null;
  /** Bytes per second over every physical interface. Linux only. */
  netIn: number | null;
  netOut: number | null;
}

/** How busy the machine is. Purely for show: any failure here is swallowed. */
export class SystemMonitor {
  private timer: NodeJS.Timeout | null = null;
  private lastCpu = cpuTimes();
  private lastNet: { at: number; in: number; out: number } | null = null;
  private stats: SystemStats;

  constructor(private readonly path: string) {
    this.stats = {
      platform: process.platform, cores: cpus().length, cpu: null,
      memUsed: totalmem() - freemem(), memTotal: totalmem(),
      diskUsed: null, diskTotal: null, netIn: null, netOut: null,
    };
  }

  start(): void {
    void this.sample();
    this.timer = setInterval(() => void this.sample(), SAMPLE_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  get current(): SystemStats {
    return this.stats;
  }

  async sample(): Promise<void> {
    const cpu = cpuTimes();
    const total = cpu.total - this.lastCpu.total;
    const busy = total > 0 ? 1 - (cpu.idle - this.lastCpu.idle) / total : this.stats.cpu;
    this.lastCpu = cpu;

    let disk: { used: number; total: number } | null = null;
    try {
      const s = await statfs(this.path);
      // What is left for us, not counting blocks reserved for root.
      const size = (s.blocks - s.bfree + s.bavail) * s.bsize;
      if (size > 0) disk = { total: size, used: (s.blocks - s.bfree) * s.bsize };
    } catch {
      /* unsupported here */
    }

    let netIn: number | null = null;
    let netOut: number | null = null;
    if (process.platform === "linux") {
      try {
        const now = { at: Date.now(), ...parseNetDev(await readFile("/proc/net/dev", "utf8")) };
        const sec = this.lastNet ? (now.at - this.lastNet.at) / 1000 : 0;
        if (this.lastNet && sec > 0) {
          netIn = Math.max(0, now.in - this.lastNet.in) / sec;
          netOut = Math.max(0, now.out - this.lastNet.out) / sec;
        }
        this.lastNet = now;
      } catch {
        /* not available in some containers */
      }
    }

    this.stats = {
      ...this.stats, cpu: busy === null ? null : Math.min(1, Math.max(0, busy)),
      memUsed: totalmem() - freemem(), memTotal: totalmem(),
      diskUsed: disk?.used ?? null, diskTotal: disk?.total ?? null, netIn, netOut,
    };
  }
}

function cpuTimes(): { idle: number; total: number } {
  let idle = 0;
  let total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  return { idle, total };
}

/** Loopback and virtual interfaces would count the same bytes twice. */
export function parseNetDev(text: string): { in: number; out: number } {
  let bytesIn = 0;
  let bytesOut = 0;
  for (const line of text.split("\n")) {
    const m = /^\s*([^:\s]+):\s*(.+)$/.exec(line);
    if (!m || /^(lo|docker|br-|veth|virbr|tun|tap|wg|tailscale)/.test(m[1]!)) continue;
    const n = m[2]!.trim().split(/\s+/).map(Number);
    bytesIn += n[0] || 0;
    bytesOut += n[8] || 0;
  }
  return { in: bytesIn, out: bytesOut };
}

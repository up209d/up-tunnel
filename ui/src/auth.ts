import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const SESSION_MS = 12 * 60 * 60_000;
const MAX_SESSIONS = 100;

const FREE_ATTEMPTS = 5;
const FIRST_WAIT_MS = 5_000;
const MAX_WAIT_MS = 15 * 60_000;
const FORGET_MS = 60 * 60_000;
const MAX_TRACKED = 10_000;

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Logged-in browsers. Kept in memory: restarting the UI logs everyone out. */
export class Sessions {
  private readonly expires = new Map<string, number>();

  create(now = Date.now()): string {
    const id = randomBytes(32).toString("base64url");
    for (const [key, at] of this.expires) if (at <= now) this.expires.delete(key);
    if (this.expires.size >= MAX_SESSIONS) this.expires.delete(this.expires.keys().next().value!);
    this.expires.set(digest(id).toString("hex"), now + SESSION_MS);
    return id;
  }

  valid(id: string | undefined, now = Date.now()): boolean {
    return id !== undefined && (this.expires.get(digest(id).toString("hex")) ?? 0) > now;
  }

  end(id: string | undefined): void {
    if (id) this.expires.delete(digest(id).toString("hex"));
  }
}

/**
 * Slows down password guessing. Per address, so an attacker cannot lock the real admin out:
 * five tries are free, then each failure doubles the wait, up to fifteen minutes.
 */
export class LoginThrottle {
  private readonly failures = new Map<string, { count: number; last: number }>();

  /** Milliseconds until this address may try again; 0 when it may now. */
  wait(ip: string, now = Date.now()): number {
    const f = this.failures.get(network(ip));
    if (!f || f.count < FREE_ATTEMPTS || now - f.last > FORGET_MS) return 0;
    const wait = Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** (f.count - FREE_ATTEMPTS));
    return Math.max(0, f.last + wait - now);
  }

  failed(ip: string, now = Date.now()): void {
    const key = network(ip);
    const f = this.failures.get(key);
    const count = f && now - f.last <= FORGET_MS ? f.count + 1 : 1;
    this.failures.delete(key); // re-inserted last, so the oldest entry is first
    if (this.failures.size >= MAX_TRACKED) this.failures.delete(this.failures.keys().next().value!);
    this.failures.set(key, { count, last: now });
  }

  succeeded(ip: string): void {
    this.failures.delete(network(ip));
  }
}

/** One IPv6 customer owns a whole /64, so addresses inside it count as one. */
function network(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head = "", tail] = ip.split("::");
  const groups = head.split(":").filter(Boolean);
  if (tail !== undefined) {
    const rest = tail.split(":").filter(Boolean);
    while (groups.length + rest.length < 8) groups.push("0");
    groups.push(...rest);
  }
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "").toLowerCase()).join(":");
}

export function samePassword(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

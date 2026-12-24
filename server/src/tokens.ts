import { randomBytes } from "node:crypto";
import { chmodSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export interface TokenEntry {
  /** Shared secret the agent presents in HELLO. */
  token: string;
  /** Human label, used in logs and /status. */
  name: string;
  /**
   * Subdomain patterns this token may claim. `*` matches any single label,
   * `dev-*` matches a prefix. Omit or use ["*"] to allow anything free.
   */
  subdomains?: string[];
  /** Inclusive public TCP port range this token may claim. Defaults to the server range. */
  ports?: [number, number];
  /** Cap on simultaneous tunnels for this token. */
  maxTunnels?: number;
}

/** What an operator may set. The secret is always generated. */
export interface TokenLimits {
  subdomains?: string[];
  ports?: [number, number];
  maxTunnels?: number;
}

export interface TokenDiff {
  added: string[];
  removed: string[];
  /** Same secret, different limits. */
  changed: string[];
  /** Same name, different secret. */
  replaced: string[];
  /** Same secret, different name. */
  renamed: Array<{ from: string; to: string }>;
}

/** Devices to drop after a change, because what they were granted no longer holds. */
export interface TokenEffects {
  revoked: TokenEntry[];
  changed: TokenEntry[];
}

export class TokenEditError extends Error {
  constructor(
    readonly code: "conflict" | "invalid" | "not_found" | "read_only" | "write_failed",
    message: string,
  ) {
    super(message);
  }
}

const MIN_SECRET = 16;
const PATTERN_RE = /^(\*|[a-z0-9][a-z0-9-]*\*?)$/;

function parseFile(text: string, path: string): { doc: unknown; list: unknown[]; entries: TokenEntry[] } {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new Error(`cannot read TOKENS_FILE ${path}: ${(err as Error).message}`);
  }
  const list = Array.isArray(doc) ? doc : (doc as { tokens?: unknown } | null)?.tokens;
  if (!Array.isArray(list)) {
    throw new Error(`${path} must be a JSON array or an object with a "tokens" array`);
  }
  const entries = list.map((raw, i): TokenEntry => {
    const e = raw as TokenEntry | null;
    if (!e || typeof e.token !== "string" || e.token.length < MIN_SECRET) {
      throw new Error(`${path}: tokens[${i}].token must be a string of at least ${MIN_SECRET} characters`);
    }
    return {
      token: e.token,
      name: typeof e.name === "string" && e.name ? e.name : `token-${i}`,
      subdomains: Array.isArray(e.subdomains) ? e.subdomains : undefined,
      ports: Array.isArray(e.ports) && e.ports.length === 2 ? [e.ports[0]!, e.ports[1]!] : undefined,
      maxTunnels: typeof e.maxTunnels === "number" ? e.maxTunnels : undefined,
    };
  });
  return { doc, list, entries };
}

function parseInline(inline: string): TokenEntry[] {
  // AUTH_TOKENS=name:secret,other:secret2 — convenient for a single-box setup.
  return inline.split(",").map((s) => s.trim()).filter(Boolean).map((pair) => {
    const idx = pair.indexOf(":");
    if (idx <= 0) {
      throw new Error(`AUTH_TOKENS entries must look like name:secret, got ${JSON.stringify(pair)}`);
    }
    return { name: pair.slice(0, idx), token: pair.slice(idx + 1) };
  });
}

function assertUnique(entries: TokenEntry[]): void {
  const seen = new Set<string>();
  for (const e of entries) {
    if (seen.has(e.token)) throw new Error(`duplicate token for ${e.name}`);
    seen.add(e.token);
  }
}

const limitsOf = (e: TokenLimits) => JSON.stringify([e.subdomains, e.ports, e.maxTunnels]);

/**
 * The agent credentials. TOKENS_FILE is the only place they are kept: the UI edits that
 * file, and a hand edit waits until someone asks for it to be loaded.
 *
 * `entries` is one array for the life of the process and its objects are updated in place,
 * because sessions and the registry compare tokens by identity.
 */
export class TokenStore {
  readonly entries: TokenEntry[] = [];
  private readonly path: string | null;
  private readonly inline: TokenEntry[];
  /** The file exactly as last loaded or saved, to notice edits made behind our back. */
  private text = "";

  constructor(file: string | null, inline: string | null) {
    this.path = file ? resolve(file) : null;
    this.inline = inline ? parseInline(inline) : [];
    let fromFile: TokenEntry[] = [];
    if (this.path) {
      try {
        this.text = readFileSync(this.path, "utf8");
      } catch (err) {
        throw new Error(`cannot read TOKENS_FILE ${this.path}: ${(err as Error).message}`);
      }
      fromFile = parseFile(this.text, this.path).entries;
    }
    this.entries.push(...fromFile, ...this.inline);
    if (this.entries.length === 0) {
      throw new Error("no agent credentials configured — set TOKENS_FILE or AUTH_TOKENS");
    }
    assertUnique(this.entries);
  }

  static fromEnv(): TokenStore {
    return new TokenStore(process.env.TOKENS_FILE || null, process.env.AUTH_TOKENS || null);
  }

  get editable(): boolean {
    return this.path !== null;
  }

  isReadOnly(entry: TokenEntry): boolean {
    return this.inline.includes(entry);
  }

  find(name: string): TokenEntry | undefined {
    return this.entries.find((e) => e.name === name);
  }

  /** Whether the file differs from what is in force, and how. */
  pending(): { changed: false } | { changed: true; error: string | null; diff: TokenDiff | null } {
    if (!this.path) return { changed: false };
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
      if (text === this.text) return { changed: false };
      return { changed: true, error: null, diff: this.compare(this.parsed(text)).diff };
    } catch (err) {
      return { changed: true, error: (err as Error).message, diff: null };
    }
  }

  private parsed(text: string): TokenEntry[] {
    const { entries } = parseFile(text, this.path!);
    if (entries.length + this.inline.length === 0) {
      throw new Error(`${this.path} has no tokens, which would lock out every device`);
    }
    assertUnique([...entries, ...this.inline]);
    return entries;
  }

  private compare(next: TokenEntry[]) {
    const current = this.entries.filter((e) => !this.isReadOnly(e));
    const pairs: Array<[TokenEntry | null, TokenEntry]> = [];
    const left = new Set(current);
    const diff: TokenDiff = { added: [], removed: [], changed: [], replaced: [], renamed: [] };

    const bySecret = new Map(current.map((e) => [e.token, e]));
    const unmatched: TokenEntry[] = [];
    for (const n of next) {
      const old = bySecret.get(n.token);
      if (!old) {
        unmatched.push(n);
        continue;
      }
      left.delete(old);
      pairs.push([old, n]);
      if (old.name !== n.name) diff.renamed.push({ from: old.name, to: n.name });
      else if (limitsOf(old) !== limitsOf(n)) diff.changed.push(n.name);
    }
    for (const n of unmatched) {
      const old = [...left].find((e) => e.name === n.name);
      if (old) {
        left.delete(old);
        pairs.push([old, n]);
        diff.replaced.push(n.name);
      } else {
        pairs.push([null, n]);
        diff.added.push(n.name);
      }
    }
    diff.removed = [...left].map((e) => e.name);
    return { diff, pairs, removed: [...left], order: next };
  }

  private apply(next: TokenEntry[]): { diff: TokenDiff; effects: TokenEffects } {
    const { diff, pairs, removed, order } = this.compare(next);
    const effects: TokenEffects = { revoked: removed, changed: [] };
    const result = new Map<TokenEntry, TokenEntry>();
    for (const [old, n] of pairs) {
      if (!old) {
        result.set(n, n);
        continue;
      }
      if (old.token !== n.token) effects.revoked.push(old);
      else if (old.name !== n.name || limitsOf(old) !== limitsOf(n)) effects.changed.push(old);
      result.set(n, old);
    }
    // The caller drops sessions by identity and may log the old name, so entries only change
    // once the effects are collected.
    for (const [old, n] of pairs) {
      if (old) {
        old.token = n.token;
        old.name = n.name;
        old.subdomains = n.subdomains;
        old.ports = n.ports;
        old.maxTunnels = n.maxTunnels;
      }
    }
    this.entries.splice(0, this.entries.length, ...order.map((n) => result.get(n)!), ...this.inline);
    return { diff, effects };
  }

  /** Takes a hand edit into force. */
  reload(): { diff: TokenDiff; effects: TokenEffects } {
    if (!this.path) throw new TokenEditError("read_only", "TOKENS_FILE is not set");
    try {
      const text = readFileSync(this.path, "utf8");
      const next = this.parsed(text);
      const out = this.apply(next);
      this.text = text;
      return out;
    } catch (err) {
      throw new TokenEditError("invalid", (err as Error).message);
    }
  }

  add(name: string, limits: TokenLimits): { secret: string } {
    const label = name.trim();
    if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(label)) {
      throw new TokenEditError("invalid", "The name needs 1-64 letters, numbers, spaces, dots, dashes or underscores.");
    }
    if (this.find(label)) throw new TokenEditError("invalid", `There is already a token named ${label}.`);
    const secret = newSecret();
    const clean = checkLimits(limits);
    this.edit((list) => list.push({ name: label, token: secret, ...clean }));
    return { secret };
  }

  setLimits(name: string, limits: TokenLimits): TokenEffects {
    const clean = checkLimits(limits);
    return this.change(name, (raw) => {
      for (const key of ["subdomains", "ports", "maxTunnels"] as const) {
        if (clean[key] === undefined) delete raw[key];
        else raw[key] = clean[key];
      }
    });
  }

  replaceSecret(name: string): { secret: string; effects: TokenEffects } {
    const secret = newSecret();
    return { secret, effects: this.change(name, (raw) => void (raw.token = secret)) };
  }

  revoke(name: string): TokenEffects {
    const entry = this.editableEntry(name);
    if (this.entries.length === 1) {
      throw new TokenEditError("invalid", "This is the only token. Add another one first, or no device could connect.");
    }
    return this.edit((list) => list.splice(list.findIndex((r) => (r as TokenEntry).token === entry.token), 1));
  }

  private editableEntry(name: string): TokenEntry {
    const matches = this.entries.filter((e) => e.name === name);
    if (matches.length === 0) throw new TokenEditError("not_found", `There is no token named ${name}.`);
    if (matches.length > 1) {
      throw new TokenEditError("invalid", `Several tokens are named ${name}. Give each its own name in tokens.json first.`);
    }
    if (this.isReadOnly(matches[0]!)) {
      throw new TokenEditError("read_only", `${name} comes from AUTH_TOKENS. Change it there and restart the server.`);
    }
    return matches[0]!;
  }

  private change(name: string, mutate: (raw: Record<string, unknown>) => void): TokenEffects {
    const entry = this.editableEntry(name);
    return this.edit((list) => {
      const raw = list.find((r) => (r as TokenEntry).token === entry.token) as Record<string, unknown>;
      // A nameless entry is labelled by position, which a later edit could shift.
      raw.name ||= entry.name;
      mutate(raw);
    });
  }

  /** Edits the parsed document, so comments and fields we do not know about survive. */
  private edit(mutate: (list: unknown[]) => void): TokenEffects {
    if (!this.path) {
      throw new TokenEditError("read_only", "Tokens come from AUTH_TOKENS. Set TOKENS_FILE to manage them here.");
    }
    if (this.pending().changed) {
      throw new TokenEditError("conflict", "tokens.json was edited by hand. Reload it before changing tokens here.");
    }
    const { doc, list } = parseFile(this.text, this.path);
    mutate(list);
    const text = JSON.stringify(doc, null, 2) + "\n";
    const next = this.parsed(text);
    this.write(text);
    this.text = text;
    return this.apply(next).effects;
  }

  private write(text: string): void {
    let tmp: string | null = null;
    try {
      // Through a symlink, so a linked file is updated rather than replaced by a copy.
      const target = realpathSync(this.path!);
      tmp = `${target}.tmp`;
      const mode = statSync(target).mode & 0o777;
      writeFileSync(tmp, text, { mode: 0o600 });
      chmodSync(tmp, mode);
      renameWithRetry(tmp, target);
    } catch (err) {
      if (tmp) {
        try {
          unlinkSync(tmp);
        } catch {
          /* never created */
        }
      }
      throw new TokenEditError("write_failed", `cannot save ${this.path}: ${(err as Error).message}`);
    }
  }
}

/** Windows refuses the rename while another program has the file open, usually for an instant. */
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      if (attempt >= 5) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

function newSecret(): string {
  return randomBytes(24).toString("hex");
}

function checkLimits(limits: TokenLimits): TokenLimits {
  const out: TokenLimits = {};
  if (limits.subdomains !== undefined) {
    if (!Array.isArray(limits.subdomains) || limits.subdomains.length > 50) {
      throw new TokenEditError("invalid", "Use at most 50 subdomain patterns.");
    }
    const patterns = limits.subdomains.map((p) => String(p).trim().toLowerCase()).filter(Boolean);
    for (const p of patterns) {
      if (!PATTERN_RE.test(p) || p.length > 63) {
        throw new TokenEditError("invalid", `"${p}" is not a valid subdomain pattern. Use a name such as pi, a prefix such as pi-*, or *.`);
      }
    }
    if (patterns.length > 0) out.subdomains = patterns;
  }
  if (limits.ports !== undefined) {
    const [lo, hi] = Array.isArray(limits.ports) ? limits.ports : [];
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo! < 1 || hi! > 65535 || lo! > hi!) {
      throw new TokenEditError("invalid", "Ports need a first and last number between 1 and 65535, smallest first.");
    }
    out.ports = [lo!, hi!];
  }
  if (limits.maxTunnels !== undefined) {
    if (!Number.isInteger(limits.maxTunnels) || limits.maxTunnels < 1 || limits.maxTunnels > 1000) {
      throw new TokenEditError("invalid", "The tunnel limit must be a whole number from 1 to 1000.");
    }
    out.maxTunnels = limits.maxTunnels;
  }
  return out;
}

/** `*` matches one label; a trailing `*` matches a prefix. */
export function subdomainAllowed(patterns: string[] | undefined, subdomain: string): boolean {
  if (!patterns || patterns.length === 0) return true;
  return patterns.some((p) => {
    if (p === "*") return true;
    if (p.endsWith("*")) return subdomain.startsWith(p.slice(0, -1));
    return p === subdomain;
  });
}

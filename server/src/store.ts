import { accessSync, constants, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { chmod, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

import { Low, Memory } from "lowdb";
import { DataFile } from "lowdb/node";

import { logger } from "./log.js";

const log = logger("store");

/**
 * One JSON document on disk, held in memory and rewritten whole on save.
 *
 * lowdb supplies the write-to-temp-then-rename and the retries Windows needs while a virus
 * scanner has the file open. Files are written compact: lowdb's own JSONFile pretty-prints,
 * which roughly doubles the size of the row-heavy files here.
 */
export class DbFile<T extends object> {
  private readonly low: Low<T>;
  private dirty = false;
  private saving: Promise<boolean> = Promise.resolve(true);
  private failing = false;
  /** Size of the last text read or written. */
  bytes = 0;

  constructor(
    readonly path: string | null,
    initial: T,
  ) {
    const adapter = path
      ? new DataFile<T>(path, {
          parse: (text) => {
            this.bytes = Buffer.byteLength(text);
            return JSON.parse(text) as T;
          },
          stringify: (data) => {
            const text = JSON.stringify(data);
            this.bytes = Buffer.byteLength(text);
            return text;
          },
        })
      : new Memory<T>();
    this.low = new Low<T>(adapter, initial);
  }

  get data(): T {
    return this.low.data;
  }

  set data(value: T) {
    this.low.data = value;
    this.dirty = true;
  }

  async read(): Promise<void> {
    await this.low.read();
  }

  touch(): void {
    this.dirty = true;
  }

  /** Writes if anything changed. Resolves false when the disk refused; never throws. */
  save(): Promise<boolean> {
    this.saving = this.saving.then(async () => {
      if (!this.dirty) return true;
      this.dirty = false;
      try {
        await this.low.write();
        if (this.path) await chmod(this.path, 0o600).catch(() => {});
        this.failing = false;
        return true;
      } catch (err) {
        this.dirty = true;
        // Retried every few seconds; say it once rather than filling the log with it.
        if (!this.failing) log.error("cannot save state", { file: this.path, err: (err as Error).message });
        this.failing = true;
        return false;
      }
    });
    return this.saving;
  }

  async remove(): Promise<void> {
    await this.saving;
    this.dirty = false;
    if (this.path) await unlink(this.path).catch(() => {});
  }
}

/** The STATE_DIR folder. `dir` is null when nothing can be kept on disk. */
export class Store {
  private constructor(
    readonly dir: string | null,
    readonly maxBytes: number,
    /** Why state is memory-only, for the operator. */
    readonly problem: string | null,
  ) {}

  static memory(maxBytes = 12_000_000): Store {
    return new Store(null, maxBytes, null);
  }

  /**
   * An unwritable folder does not stop the server: relaying traffic matters more than
   * remembering it, and an upgrade must not take tunnels down over a missing directory.
   */
  static open(path: string, maxBytes: number): Store {
    const dir = resolve(path);
    try {
      const fresh = !existsSync(dir) || readdirSync(dir).length === 0;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      accessSync(dir, constants.W_OK | constants.R_OK);
      // Only in a folder that is ours alone: STATE_DIR could name one with other things in it.
      if (fresh) writeFileSync(join(dir, ".gitignore"), "# Personal data. Never commit.\n*\n");
      return new Store(dir, maxBytes, null);
    } catch (err) {
      const problem = `cannot write to STATE_DIR ${dir}: ${(err as Error).message}`;
      log.warn("state will be lost on restart", { problem });
      return new Store(existsSync(dir) ? dir : null, maxBytes, problem);
    }
  }

  file<T extends object>(name: string, initial: T): DbFile<T> {
    return new DbFile<T>(this.dir ? join(this.dir, name) : null, initial);
  }

  /** Loads a file whose loss is tolerable; a damaged one is set aside, not deleted. */
  async load<T extends object>(name: string, initial: T): Promise<DbFile<T>> {
    const file = this.file(name, initial);
    try {
      await file.read();
      if (typeof file.data !== "object" || file.data === null) throw new Error("not an object");
    } catch (err) {
      log.warn("state file is damaged, starting it afresh", { name, err: (err as Error).message });
      if (file.path) await rename(file.path, `${file.path}.damaged`).catch(() => {});
      return this.file(name, initial);
    }
    return file;
  }

  /** Loads a file that must not be silently lost. Throws if it exists but is unusable. */
  async loadCritical<T extends object>(
    name: string,
    initial: T,
    valid: (data: T) => boolean,
  ): Promise<DbFile<T>> {
    const file = this.file(name, initial);
    try {
      await file.read();
      if (!valid(file.data)) throw new Error("unexpected contents");
    } catch (err) {
      throw new Error(
        `${file.path} cannot be read (${(err as Error).message}). It lists blocked devices, ` +
          `paused tunnels and ports closed to the internet, so the server will not start without ` +
          `it. Fix the file, or delete it to start with nothing blocked, paused or closed.`,
      );
    }
    return file;
  }

  names(): string[] {
    try {
      return this.dir ? readdirSync(this.dir) : [];
    } catch {
      return [];
    }
  }
}

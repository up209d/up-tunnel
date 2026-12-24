import { createHash, timingSafeEqual } from "node:crypto";
import { connect, type Socket } from "node:net";

import { guardLabel, targetLabel, type RequiredPair, type TunnelSpec } from "./config.js";
import { log } from "./log.js";
import {
  FrameType,
  encodeStreamAck,
  encodeStreamData,
  encodeStreamJson,
  encodeStreamOnly,
} from "./protocol.js";

const LOCAL_CONNECT_TIMEOUT_MS = 10_000;
const MAX_HEAD_BUFFER = 32 * 1024;

const UNAUTHORIZED_BODY = "Unauthorized\n";
const UNAUTHORIZED = Buffer.from(
  "HTTP/1.1 401 Unauthorized\r\n" +
    'WWW-Authenticate: Header realm="uptunnel"\r\n' +
    "Content-Type: text/plain\r\n" +
    `Content-Length: ${UNAUTHORIZED_BODY.length}\r\n` +
    "Cache-Control: no-store\r\n" +
    "Connection: close\r\n\r\n" +
    UNAUTHORIZED_BODY,
);

/** What a stream needs from the agent, kept narrow to avoid an import cycle. */
export interface StreamPeer {
  send(frame: Buffer): void;
  onStreamFinished(id: number): void;
}

/**
 * One tunnelled connection, bridged between the agent's WebSocket and a local socket.
 *
 * Both directions are credit-limited (docs/PROTOCOL.md § Flow control): we stop sending
 * when the server's grant runs out, and we only grant the server more once our local
 * socket has actually accepted what it sent.
 */
export class ClientStream {
  private socket: Socket | null = null;
  private connected = false;
  private sendCredit: number;
  private recvUnacked = 0;
  private pausedForCredit = false;
  private pausedGlobally = false;
  private sentEof = false;
  private receivedEof = false;
  private finished = false;

  /** Frames that arrive while the local connection is still being established. */
  private queued: Buffer[] = [];
  private queuedEof = false;

  /** Host-header rewriting has to hold the request head back until it's complete. */
  private headBuf: Buffer[] = [];
  private headLen = 0;
  private headDone: boolean;

  /**
   * "checking" until the request head proves it carries the required header or cookie; nothing
   * dials the local service before then. "rejected" discards the rest of the request.
   */
  private gate: "checking" | "open" | "rejected";

  constructor(
    readonly id: number,
    private readonly spec: TunnelSpec,
    private readonly peer: StreamPeer,
    window: number,
  ) {
    this.sendCredit = window;
    this.headDone = !(spec.kind === "http" && spec.rewriteHost);
    // Deliberately not limited to http: a guard on any other kind must block, not vanish.
    this.gate = guardLabel(spec) ? "checking" : "open";
  }

  // ---- required header or cookie --------------------------------------------

  private authorized(head: Buffer): boolean {
    const { requireHeader, requireCookie } = this.spec;
    return (
      (requireHeader !== undefined && hasRequiredHeader(head, requireHeader)) ||
      (requireCookie !== undefined && hasRequiredCookie(head, requireCookie))
    );
  }

  private checkGate(ended: boolean): void {
    const head = this.queued.length === 1 ? this.queued[0]! : Buffer.concat(this.queued);
    const complete = head.indexOf("\r\n\r\n") !== -1;
    if (!complete && !ended && head.length < MAX_HEAD_BUFFER) return;

    if (complete && this.authorized(head)) {
      this.gate = "open";
      this.dial();
      return;
    }

    this.gate = "rejected";
    log.warn(`stream ${this.id}: rejected, missing or wrong ${guardLabel(this.spec)}`);
    this.queued = [];
    this.recvUnacked += head.length;
    this.flushAck();
    this.peer.send(encodeStreamData(this.id, UNAUTHORIZED));
    // EOF rather than RESET, which could destroy the socket before the 401 is flushed.
    // The stream then ends when the visitor's side closes.
    this.sentEof = true;
    this.peer.send(encodeStreamOnly(FrameType.StreamEof, this.id));
  }

  // ---- establishing the local connection ------------------------------------

  open(): void {
    if (this.gate === "open") this.dial();
  }

  private dial(): void {
    const socket = connect({ host: this.spec.targetHost, port: this.spec.targetPort });
    socket.setNoDelay(true);

    const timer = setTimeout(() => {
      socket.destroy();
      this.dialFailed(`connect to ${targetLabel(this.spec)} timed out`);
    }, LOCAL_CONNECT_TIMEOUT_MS);

    socket.once("connect", () => {
      clearTimeout(timer);
      this.attach(socket);
    });

    socket.once("error", (err) => {
      clearTimeout(timer);
      if (!this.connected) this.dialFailed(`${targetLabel(this.spec)}: ${err.message}`);
    });
  }

  private dialFailed(message: string): void {
    if (this.finished) return;
    this.finished = true;
    log.warn(`stream ${this.id}: ${message}`);
    this.peer.send(
      encodeStreamJson(FrameType.StreamReset, this.id, { code: "dial_failed", message }),
    );
    this.peer.onStreamFinished(this.id);
  }

  private attach(socket: Socket): void {
    if (this.finished) {
      socket.destroy();
      return;
    }
    this.socket = socket;
    this.connected = true;
    log.debug(`stream ${this.id}: connected to ${targetLabel(this.spec)}`);

    socket.on("data", (chunk: Buffer) => this.onLocalData(chunk));
    socket.on("end", () => this.onLocalEnd());
    socket.on("drain", () => this.flushAck());
    socket.on("error", () => this.destroy("local_error"));
    socket.on("close", () => this.finish());

    for (const frame of this.queued) this.writeLocal(frame);
    this.queued = [];
    if (this.queuedEof) this.onEof();

    if (this.pausedGlobally) socket.pause();
  }

  // ---- local -> server ------------------------------------------------------

  private onLocalData(chunk: Buffer): void {
    if (this.finished || this.sentEof) return;
    this.peer.send(encodeStreamData(this.id, chunk));

    this.sendCredit -= chunk.length;
    if (this.sendCredit <= 0 && !this.pausedForCredit) {
      this.pausedForCredit = true;
      this.socket?.pause();
    }
  }

  private onLocalEnd(): void {
    if (this.finished || this.sentEof) return;
    this.sentEof = true;
    this.peer.send(encodeStreamOnly(FrameType.StreamEof, this.id));
    if (this.receivedEof) this.finish();
  }

  onAck(bytes: number): void {
    if (this.finished) return;
    this.sendCredit += bytes;
    this.maybeResume();
  }

  // ---- server -> local ------------------------------------------------------

  onData(payload: Buffer): void {
    if (this.finished || this.receivedEof) return;
    if (this.gate === "rejected") {
      this.recvUnacked += payload.length;
      this.flushAck();
      return;
    }
    if (!this.connected) {
      this.queued.push(payload);
      if (this.gate === "checking") this.checkGate(false);
      return;
    }
    this.writeLocal(payload);
  }

  private writeLocal(payload: Buffer): void {
    // Credit accounting is on bytes received, independent of how many we write locally —
    // the head buffer below can hold some back for a moment.
    this.recvUnacked += payload.length;

    const out = this.headDone ? payload : this.consumeHead(payload);
    if (out.length === 0) {
      this.flushAck();
      return;
    }
    if (this.socket!.write(out)) this.flushAck();
  }

  /** Buffers until the request head is complete, then rewrites its Host line. */
  private consumeHead(chunk: Buffer): Buffer {
    this.headBuf.push(chunk);
    this.headLen += chunk.length;
    const head = this.headBuf.length === 1 ? this.headBuf[0]! : Buffer.concat(this.headBuf);

    if (head.indexOf("\r\n\r\n") === -1 && this.headLen < MAX_HEAD_BUFFER) return Buffer.alloc(0);

    this.headBuf = [];
    this.headLen = 0;
    this.headDone = true;
    return rewriteHostHeader(head, targetLabel(this.spec));
  }

  onEof(): void {
    if (this.finished || this.receivedEof) return;
    if (this.gate === "checking") this.checkGate(true);
    if (this.gate === "rejected") {
      this.finish();
      return;
    }
    if (!this.connected) {
      this.queuedEof = true;
      return;
    }
    this.receivedEof = true;
    // Anything still held back for a Host rewrite has to go out before the half-close.
    if (this.headBuf.length > 0) {
      const head = Buffer.concat(this.headBuf);
      this.headBuf = [];
      this.headDone = true;
      this.socket!.write(rewriteHostHeader(head, targetLabel(this.spec)));
    }
    this.flushAck();
    this.socket!.end();
    if (this.sentEof) this.finish();
  }

  private flushAck(): void {
    if (this.recvUnacked === 0 || this.finished) return;
    const n = this.recvUnacked;
    this.recvUnacked = 0;
    this.peer.send(encodeStreamAck(this.id, n));
  }

  // ---- backpressure on the shared WebSocket ---------------------------------

  setGlobalPause(paused: boolean): void {
    if (this.pausedGlobally === paused || this.finished) return;
    this.pausedGlobally = paused;
    if (paused) this.socket?.pause();
    else this.maybeResume();
  }

  private maybeResume(): void {
    if (this.finished || this.pausedGlobally || this.sendCredit <= 0) return;
    if (!this.pausedForCredit) return;
    this.pausedForCredit = false;
    this.socket?.resume();
  }

  // ---- teardown -------------------------------------------------------------

  onReset(): void {
    this.destroy("peer_reset");
  }

  /** Aborts both directions. "peer_reset" skips telling the peer. */
  destroy(reason: string): void {
    if (this.finished) return;
    this.finished = true;
    if (reason !== "peer_reset") {
      this.peer.send(encodeStreamJson(FrameType.StreamReset, this.id, { code: reason }));
    }
    this.socket?.destroy();
    this.peer.onStreamFinished(this.id);
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.peer.onStreamFinished(this.id);
  }
}

/** True when the head carries the header. Names match in any case, values exactly. */
export function hasRequiredHeader(request: Buffer, required: RequiredPair): boolean {
  return headerValues(request, required.name).some((v) => secretsEqual(v, required.value));
}

/** The same for one cookie among those in the Cookie header. */
export function hasRequiredCookie(request: Buffer, required: RequiredPair): boolean {
  return headerValues(request, "cookie")
    .flatMap((v) => v.split(";"))
    .some((pair) => {
      const eq = pair.indexOf("=");
      if (eq === -1 || trimBlanks(pair.slice(0, eq)).toLowerCase() !== required.name.toLowerCase()) {
        return false;
      }
      return secretsEqual(trimBlanks(pair.slice(eq + 1)), required.value);
    });
}

/** Values of every header called `name`, in any case. Never looks past the head. */
function headerValues(request: Buffer, name: string): string[] {
  const end = request.indexOf("\r\n\r\n");
  if (end === -1) return [];
  const wanted = name.toLowerCase();
  const values: string[] = [];
  for (const line of request.subarray(0, end).toString("latin1").split("\r\n").slice(1)) {
    const colon = line.indexOf(":");
    if (colon !== -1 && line.slice(0, colon).toLowerCase() === wanted) {
      values.push(trimBlanks(line.slice(colon + 1)));
    }
  }
  return values;
}

function trimBlanks(s: string): string {
  return s.replace(/^[ \t]+|[ \t]+$/g, "");
}

/** Constant-time comparison over digests, so neither content nor length leaks. */
function secretsEqual(a: string, b: string): boolean {
  const digest = (s: string) => createHash("sha256").update(s, "latin1").digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** Replaces the first Host header value; leaves the rest of the head untouched. */
export function rewriteHostHeader(head: Buffer, target: string): Buffer {
  // latin1 is a byte-preserving round trip, so a header rewrite can't corrupt a body.
  const text = head.toString("latin1");
  const replaced = text.replace(/^Host:[^\r\n]*/im, `Host: ${target}`);
  return replaced === text ? head : Buffer.from(replaced, "latin1");
}

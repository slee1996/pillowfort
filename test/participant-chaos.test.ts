import { beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { canonicalBase64UrlV4 } from "../src/applicationEventsV4";
import { verifySecureDeviceResumeProofV4 } from "../src/deviceAuthV4";
import { verifyRoomInvitationAuthV4 } from "../src/roomInvitationAuthV4";
import {
  roomInvitationKeyPackageDigestV4,
  verifyRoomInvitationMemberBindingV4,
} from "../src/roomInvitationMemberBindingV4";
import {
  SECURE_ADMISSION_TTL_MS_V4,
  getSecureRelayDeviceSignatureKeyV4,
  parseSecureClientFrameV4,
  type SecureRelayActorV4,
  type SecureRelayEffectV4,
  type SecureRelayStateV4,
} from "../src/secureRelayV4";
import {
  parseSecureAuthenticateFrameV4,
  type SecureAuthChallengeFrameV4,
  type SecureServerFrameV4,
} from "../src/secureTransportV4";
import {
  advanceSecureRelayV4,
  createSecureRelayStateV4,
  disconnectSecureRelayDeviceV4,
  reduceSecureRelayV4,
} from "../verification/relay-conformance";
import { initializeMls } from "../src/participant/mlsCrypto";
import {
  CryptoStateStoreError,
  MemoryCryptoStateStore,
  type OpaqueCryptoStateCommitResult,
  type RoomCryptoStateStore,
} from "../src/participant/cryptoStateStore";
import { MemoryRoomCryptoLockCoordinator } from "../src/participant/roomCryptoLock";
import { createParticipantStore, type ParticipantStore } from "../src/participant/gameStore";
import { ParticipantEvents } from "../src/participant/events";
import { SecureRoomController } from "../src/participant/secureRoomController";
import { generateRoomId, generateRoomSecret } from "../src/participant/roomSecret";
import { parseRoomInvitationUrl } from "../src/participant/roomInvitation";

function randomId(bytes = 16): string {
  return canonicalBase64UrlV4(crypto.getRandomValues(new Uint8Array(bytes)));
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function waitFor(predicate: () => boolean, label: string | (() => string), timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  const msg = typeof label === "function" ? label() : label;
  throw new Error(`Timed out waiting for: ${msg}`);
}

/** Fault-injecting, revision-auditing wrapper over MemoryCryptoStateStore. */
class ChaosCryptoStateStore implements RoomCryptoStateStore {
  private readonly inner = new MemoryCryptoStateStore();
  readonly lastRevisionByKey = new Map<string, number>();
  private queuedFailures: Array<"storage-error" | "revision-conflict"> = [];
  commits = 0;
  injectedFailures = 0;

  failNext(kind: "storage-error" | "revision-conflict", count = 1): void {
    for (let i = 0; i < count; i++) this.queuedFailures.push(kind);
  }

  private assertMonotonic(key: string, res: OpaqueCryptoStateCommitResult, strict: boolean): OpaqueCryptoStateCommitResult {
    if (res.committed) {
      const prev = this.lastRevisionByKey.get(key) ?? 0;
      if (strict) expect(res.revision, `durable revision regressed for ${key}`).toBeGreaterThan(prev);
      else expect(res.revision, `durable lifecycle revision regressed for ${key}`).toBeGreaterThanOrEqual(prev);
      this.lastRevisionByKey.set(key, res.revision);
      this.commits++;
    }
    return res;
  }

  loadOpaqueState(key: string) {
    return this.inner.loadOpaqueState(key);
  }

  async createProvisionalOpaqueState(key: string, roomScope: string, state: Uint8Array) {
    return this.assertMonotonic(key, await this.inner.createProvisionalOpaqueState(key, roomScope, state), true);
  }

  async compareAndSetOpaqueState(key: string, expectedRevision: number | null, state: Uint8Array): Promise<OpaqueCryptoStateCommitResult> {
    const fault = this.queuedFailures.shift();
    if (fault === "storage-error") {
      this.injectedFailures++;
      throw new CryptoStateStoreError("storage-error", "Injected transient storage failure");
    }
    if (fault === "revision-conflict") {
      this.injectedFailures++;
      const current = await this.inner.loadOpaqueState(key);
      return { committed: false, reason: "revision-conflict", currentRevision: current?.revision ?? null };
    }
    return this.assertMonotonic(key, await this.inner.compareAndSetOpaqueState(key, expectedRevision, state), true);
  }

  async markOpaqueStateAuthenticationAmbiguous(key: string, expectedRevision: number) {
    return this.assertMonotonic(key, await this.inner.markOpaqueStateAuthenticationAmbiguous(key, expectedRevision), false);
  }

  async markOpaqueStateEstablished(key: string, expectedRevision: number) {
    return this.assertMonotonic(key, await this.inner.markOpaqueStateEstablished(key, expectedRevision), false);
  }

  compareAndDeleteOpaqueState(key: string, expectedRevision: number) {
    return this.inner.compareAndDeleteOpaqueState(key, expectedRevision);
  }

  async compareAndMoveOpaqueState(source: string, expectedRevision: number, destination: string, roomScope?: string) {
    const res = await this.inner.compareAndMoveOpaqueState(source, expectedRevision, destination, roomScope);
    if (res.moved) {
      const prev = this.lastRevisionByKey.get(destination) ?? 0;
      expect(res.revision).toBeGreaterThan(prev);
      this.lastRevisionByKey.set(destination, res.revision);
    }
    return res;
  }

  close() {
    return this.inner.close();
  }
}

/** Minimal spec-compatible in-process WebSocket for SecureRoomController. */
class VirtualSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readyState = VirtualSocket.CONNECTING;
  url: string;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  constructor(
    url: string,
    private readonly onClientSend: (data: string) => void,
    private readonly onClientClose: (code: number, reason: string) => void,
  ) {
    super();
    this.url = url;
  }

  send(data: string): void {
    if (this.readyState !== VirtualSocket.OPEN) throw new Error("VirtualSocket not open");
    this.onClientSend(data);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === VirtualSocket.CLOSED) return;
    this.readyState = VirtualSocket.CLOSED;
    queueMicrotask(() => {
      this.onClientClose(code, reason);
      const ev = { type: "close", code, reason } as CloseEvent;
      this.onclose?.(ev);
      this.dispatchEvent(new Event("close"));
    });
  }

  _serverOpen(): void {
    if (this.readyState !== VirtualSocket.CONNECTING) return;
    this.readyState = VirtualSocket.OPEN;
    const ev = new Event("open");
    this.onopen?.(ev);
    this.dispatchEvent(ev);
  }

  _serverDeliver(frame: object): void {
    if (this.readyState !== VirtualSocket.OPEN) return;
    const data = JSON.stringify(frame);
    queueMicrotask(() => {
      if (this.readyState !== VirtualSocket.OPEN) return;
      const ev = new MessageEvent("message", { data });
      this.onmessage?.(ev);
      this.dispatchEvent(ev);
    });
  }

  _serverClose(code = 1006, reason = "injected drop"): void {
    if (this.readyState === VirtualSocket.CLOSED) return;
    this.readyState = VirtualSocket.CLOSED;
    queueMicrotask(() => {
      const ev = { type: "close", code, reason } as CloseEvent;
      this.onclose?.(ev);
      this.dispatchEvent(new Event("close"));
    });
  }
}

interface AttachedSocket {
  ws: VirtualSocket;
  connectionId: string;
  challenge: string;
  deviceId: string | null;
  authentication: "invitation" | "device" | null;
  authenticated: boolean;
  label: string;
}

type OutboundHook = (
  deviceId: string,
  frame: SecureServerFrameV4,
  sock: AttachedSocket,
) => "deliver" | "drop" | "drop-and-close";

type InboundHook = (
  deviceId: string | null,
  frame: Record<string, unknown>,
  sock: AttachedSocket,
) => "accept" | "drop" | "drop-and-close";

/** In-process adversarial relay running the real reducer via verification/relay-conformance.ts. */
class ChaosRelay {
  state: SecureRelayStateV4 | null = null;
  roomAuthPublicKey: string | null = null;
  clockOffsetMs = 0;
  readonly sockets = new Set<AttachedSocket>();
  private queue: Promise<void> = Promise.resolve();
  outboundHook: OutboundHook | null = null;
  inboundHook: InboundHook | null = null;
  readonly observedSentByLabel = new Map<string, Array<{ kind: string; relayKind?: string; replaying: boolean }>>();
  readonly errorLog: string[] = [];
  readonly closeLog: string[] = [];
  private readonly replayingBySocket = new WeakMap<VirtualSocket, { replaying: boolean; resumeReqId: string | null }>();

  constructor(readonly roomId: string) {}

  now(): number {
    return Date.now() + this.clockOffsetMs;
  }

  private serialize(fn: () => Promise<void>): void {
    this.queue = this.queue.then(fn, fn);
  }

  createSocket(label: string, url: string): WebSocket {
    const connectionId = randomId();
    const challenge = randomId(32);
    const attached: AttachedSocket = {
      ws: null as unknown as VirtualSocket,
      connectionId,
      challenge,
      deviceId: null,
      authentication: null,
      authenticated: false,
      label,
    };
    const ws = new VirtualSocket(
      url,
      (raw) => this.handleClientMessage(attached, raw),
      (code, reason) => {
        this.closeLog.push(`${label}:client-close:${code}:${reason}`);
        this.handleSocketDisconnect(attached);
      },
    );
    attached.ws = ws;
    this.replayingBySocket.set(ws, { replaying: false, resumeReqId: null });
    this.sockets.add(attached);
    queueMicrotask(() => {
      ws._serverOpen();
      const challengeFrame: SecureAuthChallengeFrameV4 = {
        kind: "secure-auth-challenge",
        v: 4,
        suite: 32,
        connectionId,
        challenge,
        roomInstance: this.state?.roomInstance ?? null,
      };
      ws._serverDeliver(challengeFrame);
    });
    return ws as unknown as WebSocket;
  }

  forceDropDevice(deviceId: string, code = 1006, reason = "chaos drop"): void {
    for (const s of [...this.sockets]) {
      if (s.authenticated && s.deviceId === deviceId) {
        s.ws._serverClose(code, reason);
        this.handleSocketDisconnect(s);
      }
    }
  }

  async advanceClock(ms: number): Promise<void> {
    this.clockOffsetMs += ms;
    await new Promise<void>((resolve, reject) => {
      this.serialize(async () => {
        try {
          if (!this.state || this.state.lifecycle !== "open") return;
          const res = advanceSecureRelayV4(this.state, { now: this.now(), nextGrantTokenId: randomId() });
          if (res.ok) {
            this.state = res.state;
            this.dispatchEffects(res.effects);
          }
          resolve();
        } catch (err) {
          reject(err);
        }
      });
    });
  }

  private socketForDevice(deviceId: string): AttachedSocket | null {
    for (const s of this.sockets) {
      if (s.authenticated && s.deviceId === deviceId && s.ws.readyState === VirtualSocket.OPEN) return s;
    }
    return null;
  }

  private deliverTo(deviceId: string, frame: SecureServerFrameV4): void {
    const sock = this.socketForDevice(deviceId);
    if (!sock) return;
    const replayState = this.replayingBySocket.get(sock.ws);
    if (replayState && frame.type === "frame-accepted" && replayState.resumeReqId && frame.messageId === replayState.resumeReqId) {
      replayState.replaying = false;
      replayState.resumeReqId = null;
    }
    const action = this.outboundHook?.(deviceId, frame, sock) ?? "deliver";
    if (action === "drop") return;
    if (action === "drop-and-close") {
      sock.ws._serverClose(1006, "chaos cut");
      this.handleSocketDisconnect(sock);
      return;
    }
    sock.ws._serverDeliver(frame);
  }

  private handleSocketDisconnect(attached: AttachedSocket): void {
    this.serialize(async () => {
      this.sockets.delete(attached);
      if (!attached.authenticated || !attached.deviceId || !attached.authentication || !this.state) return;
      attached.authenticated = false;
      if (this.state.lifecycle !== "open") return;
      const res = disconnectSecureRelayDeviceV4(
        this.state,
        { deviceId: attached.deviceId, connectionId: attached.connectionId, authentication: attached.authentication },
        { now: this.now(), nextGrantTokenId: randomId() },
      );
      if (res.ok) {
        this.state = res.state;
        this.dispatchEffects(res.effects);
      }
    });
  }

  private handleClientMessage(attached: AttachedSocket, raw: string): void {
    this.serialize(async () => {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed.kind === "host-path-reply") return;
      const inAction = this.inboundHook?.(attached.deviceId, parsed, attached) ?? "accept";
      if (inAction === "drop") return;
      if (inAction === "drop-and-close") {
        attached.ws._serverClose(1006, "chaos inbound cut");
        this.handleSocketDisconnect(attached);
        return;
      }

      // Client-side replay discipline check: never emit ordinary delivery-ack or application frames during replay!
      const replayState = this.replayingBySocket.get(attached.ws);
      if (replayState) {
        const log = this.observedSentByLabel.get(attached.label) ?? [];
        log.push({
          kind: String(parsed.kind),
          relayKind: typeof parsed.relayKind === "string" ? parsed.relayKind : undefined,
          replaying: replayState.replaying,
        });
        this.observedSentByLabel.set(attached.label, log);
        if (parsed.kind === "resume-complete" && typeof parsed.requestId === "string") {
          replayState.resumeReqId = parsed.requestId;
        }
        if (replayState.replaying) {
          expect(parsed.kind, `${attached.label} sent delivery-ack during replay`).not.toBe("delivery-ack");
          if (parsed.kind === "relay") {
            expect(parsed.relayKind, `${attached.label} sent ordinary application during replay`).not.toBe("application");
          }
        }
      }

      if (!attached.authenticated) {
        const auth = parseSecureAuthenticateFrameV4(parsed);
        if (!auth) {
          this.errorLog.push(`${attached.label}:preauth:invalid-frame:${JSON.stringify(parsed).slice(0, 120)}`);
          attached.ws._serverDeliver({ kind: "secure-server", v: 4, suite: 32, type: "error", code: "invalid-frame" });
          return;
        }
        const deviceId = auth.mode === "resume" ? auth.frame.deviceId : auth.frame.hello.deviceId;
        let roomAuthPublicKey = this.roomAuthPublicKey;
        if (auth.mode === "setup") {
          if (this.state) {
            attached.ws._serverDeliver({ kind: "secure-server", v: 4, suite: 32, type: "error", code: "room-exists" });
            return;
          }
          const okAuth = await verifyRoomInvitationAuthV4({
            context: {
              mode: "setup",
              roomId: this.roomId,
              roomInstance: auth.frame.hello.roomInstance,
              deviceId,
              connectionId: attached.connectionId,
              requestId: auth.frame.requestId,
              challenge: attached.challenge,
              devicePublicKey: auth.frame.signaturePublicKey,
            },
            auth: auth.auth,
          });
          if (!okAuth) {
            attached.ws._serverDeliver({ kind: "secure-server", v: 4, suite: 32, type: "error", code: "authentication-failed" });
            return;
          }
          roomAuthPublicKey = auth.auth.publicKey!;
          const okBinding = await verifyRoomInvitationMemberBindingV4({
            binding: auth.frame.memberBinding,
            invitationPublicKey: roomAuthPublicKey,
            expected: {
              mode: "founder",
              roomId: this.roomId,
              roomInstance: auth.frame.hello.roomInstance,
              deviceId,
              admissionId: auth.frame.requestId,
              signaturePublicKey: auth.frame.signaturePublicKey,
              keyPackageDigest: await roomInvitationKeyPackageDigestV4(auth.frame.hello.keyPackage),
            },
          });
          if (!okBinding) {
            attached.ws._serverDeliver({ kind: "secure-server", v: 4, suite: 32, type: "error", code: "authentication-failed" });
            return;
          }
        } else if (auth.mode === "join") {
          if (!this.state || !roomAuthPublicKey) {
            attached.ws._serverDeliver({ kind: "secure-server", v: 4, suite: 32, type: "error", code: "room-not-found" });
            return;
          }
          const okAuth = await verifyRoomInvitationAuthV4({
            context: {
              mode: "join",
              roomId: this.roomId,
              roomInstance: this.state.roomInstance,
              deviceId,
              connectionId: attached.connectionId,
              requestId: auth.frame.requestId,
              challenge: attached.challenge,
              devicePublicKey: auth.frame.signaturePublicKey,
            },
            auth: auth.auth,
            storedPublicKey: roomAuthPublicKey,
          });
          const okBinding = okAuth && (await verifyRoomInvitationMemberBindingV4({
            binding: auth.frame.memberBinding,
            invitationPublicKey: roomAuthPublicKey,
            expected: {
              mode: "admission",
              roomId: this.roomId,
              roomInstance: this.state.roomInstance,
              deviceId,
              admissionId: auth.frame.requestId,
              signaturePublicKey: auth.frame.signaturePublicKey,
              keyPackageDigest: await roomInvitationKeyPackageDigestV4(auth.frame.hello.keyPackage),
            },
          }));
          if (!okBinding) {
            attached.ws._serverDeliver({ kind: "secure-server", v: 4, suite: 32, type: "error", code: "authentication-failed" });
            return;
          }
        } else {
          if (!this.state) {
            attached.ws._serverDeliver({ kind: "secure-server", v: 4, suite: 32, type: "error", code: "room-not-found" });
            return;
          }
          const storedKey = getSecureRelayDeviceSignatureKeyV4(this.state, deviceId);
          const okProof = storedKey && (await verifySecureDeviceResumeProofV4(
            {
              roomId: this.roomId,
              roomInstance: this.state.roomInstance,
              deviceId,
              connectionId: attached.connectionId,
              requestId: auth.frame.requestId,
              challenge: attached.challenge,
            },
            auth.resumeProof,
            storedKey,
          ));
          if (!okProof) {
            this.errorLog.push(`${attached.label}:resume:bad-proof:storedKey=${!!storedKey}`);
            attached.ws._serverDeliver({ kind: "secure-server", v: 4, suite: 32, type: "error", code: "authentication-failed" });
            return;
          }
        }

        const actor: SecureRelayActorV4 = {
          deviceId,
          connectionId: attached.connectionId,
          authentication: auth.mode === "resume" ? "device" : "invitation",
        };
        const replaced = auth.mode === "resume" ? this.socketForDevice(deviceId) : null;
        const transition = auth.mode === "setup"
          ? await createSecureRelayStateV4(actor, auth.frame, this.now())
          : await reduceSecureRelayV4(this.state!, actor, auth.frame, {
              now: this.now(),
              nextGrantTokenId: randomId(),
            });
        if (!transition.ok) {
          this.errorLog.push(`${attached.label}:${auth.mode}:transition:${transition.code}`);
          attached.ws._serverDeliver({ kind: "secure-server", v: 4, suite: 32, type: "error", code: transition.code });
          attached.ws._serverClose(4001, transition.code);
          return;
        }
        this.state = transition.state;
        this.roomAuthPublicKey = roomAuthPublicKey;
        attached.authenticated = true;
        attached.deviceId = deviceId;
        attached.authentication = actor.authentication;
        if (replaced && replaced !== attached) {
          replaced.authenticated = false;
          replaced.ws._serverClose(4001, "connection replaced");
        }
        const member = transition.state.members.find((m) => m.deviceId === deviceId);
        if (auth.mode === "resume" && member?.status === "pending" && member.resumePhase === "replaying-backlog") {
          const rs = this.replayingBySocket.get(attached.ws);
          if (rs) rs.replaying = true;
        }
        if (auth.mode === "join") {
          const founderBinding = transition.state.members.find((m) => m.joinedOrder === 1)!.memberBinding;
          attached.ws._serverDeliver({
            kind: "secure-server",
            v: 4,
            suite: 32,
            type: "authenticated",
            mode: "join",
            roomInstance: transition.state.roomInstance,
            deviceId,
            status: "pending",
            founderBinding,
          });
        } else {
          attached.ws._serverDeliver({
            kind: "secure-server",
            v: 4,
            suite: 32,
            type: "authenticated",
            mode: auth.mode,
            roomInstance: transition.state.roomInstance,
            deviceId,
            status: member?.status === "active" ? "active" : "pending",
          });
        }
        this.dispatchEffects(transition.effects);
        return;
      }

      const frame = parseSecureClientFrameV4(parsed);
      if (!frame || !this.state || !attached.deviceId || !attached.authentication) {
        attached.ws._serverDeliver({ kind: "secure-server", v: 4, suite: 32, type: "error", code: "invalid-frame" });
        return;
      }
      const transition = await reduceSecureRelayV4(
        this.state,
        { deviceId: attached.deviceId, connectionId: attached.connectionId, authentication: attached.authentication },
        frame,
        { now: this.now(), nextGrantTokenId: randomId() },
      );
      if (!transition.ok) {
        this.errorLog.push(`${attached.label}:${frame.kind}:transition:${transition.code}`);
        attached.ws._serverDeliver({ kind: "secure-server", v: 4, suite: 32, type: "error", code: transition.code });
        return;
      }
      this.state = transition.state;
      this.dispatchEffects(transition.effects);
    });
  }

  private dispatchEffects(effects: readonly SecureRelayEffectV4[]): void {
    for (const effect of effects) {
      switch (effect.type) {
        case "deliver-key-package":
          this.deliverTo(effect.toDeviceId, {
            kind: "secure-server", v: 4, suite: 32, type: "deliver-key-package",
            fromDeviceId: effect.fromDeviceId, admissionId: effect.admissionId,
            hello: effect.hello, memberBinding: effect.memberBinding,
          });
          break;
        case "route-relay":
          for (const d of effect.toDeviceIds) {
            this.deliverTo(d, {
              kind: "secure-server", v: 4, suite: 32, type: "relay",
              fromDeviceId: effect.fromDeviceId, frame: effect.frame, logicalOrder: effect.logicalOrder,
            });
          }
          break;
        case "application-preview":
          this.deliverTo(effect.toHostDeviceId, {
            kind: "secure-server", v: 4, suite: 32, type: "application-preview",
            fromDeviceId: effect.fromDeviceId, frame: effect.frame, logicalOrder: effect.logicalOrder,
          });
          break;
        case "commit-preview":
          this.deliverTo(effect.toHostDeviceId, {
            kind: "secure-server", v: 4, suite: 32, type: "commit-preview",
            fromDeviceId: effect.fromDeviceId, frame: effect.frame, logicalOrder: effect.logicalOrder,
          });
          break;
        case "admission-proof-preview":
          this.deliverTo(effect.toHostDeviceId, {
            kind: "secure-server", v: 4, suite: 32, type: "admission-proof-preview",
            fromDeviceId: effect.fromDeviceId, frame: effect.frame, logicalOrder: effect.logicalOrder,
          });
          break;
        case "order-granted":
          this.deliverTo(effect.toDeviceId, { kind: "secure-server", v: 4, suite: 32, type: "order-granted", grant: effect.grant });
          break;
        case "order-expired":
          this.deliverTo(effect.deviceId, { kind: "secure-server", v: 4, suite: 32, type: "order-expired", tokenId: effect.tokenId });
          break;
        case "order-cancelled":
          this.deliverTo(effect.deviceId, { kind: "secure-server", v: 4, suite: 32, type: "order-cancelled", requestId: effect.requestId, reason: effect.reason });
          break;
        case "frame-accepted":
          this.deliverTo(effect.deviceId, { kind: "secure-server", v: 4, suite: 32, type: "frame-accepted", messageId: effect.messageId });
          break;
        case "application-accepted":
          this.deliverTo(effect.deviceId, {
            kind: "secure-server", v: 4, suite: 32, type: "application-result",
            messageId: effect.messageId, logicalOrder: effect.logicalOrder, result: "accepted", reason: null,
          });
          break;
        case "application-rejected":
          this.deliverTo(effect.deviceId, {
            kind: "secure-server", v: 4, suite: 32, type: "application-result",
            messageId: effect.messageId, logicalOrder: effect.logicalOrder, result: "rejected", reason: effect.reason,
          });
          break;
        case "commit-rejected":
          this.deliverTo(effect.deviceId, {
            kind: "secure-server", v: 4, suite: 32, type: "commit-rejected", messageId: effect.messageId, reason: effect.reason,
          });
          break;
        case "replay-backlog":
          for (const entry of effect.entries) {
            if (entry.kind === "relay") {
              this.deliverTo(effect.toDeviceId, {
                kind: "secure-server", v: 4, suite: 32, type: "relay",
                fromDeviceId: entry.fromDeviceId, frame: entry.frame, logicalOrder: entry.logicalOrder,
              });
            } else if (entry.kind === "application-result") {
              this.deliverTo(effect.toDeviceId, {
                kind: "secure-server", v: 4, suite: 32, type: "application-result",
                messageId: entry.messageId, logicalOrder: entry.logicalOrder, result: entry.result, reason: entry.reason,
              });
            } else if (entry.kind === "commit-result") {
              this.deliverTo(
                effect.toDeviceId,
                entry.result === "accepted"
                  ? { kind: "secure-server", v: 4, suite: 32, type: "frame-accepted", messageId: entry.messageId }
                  : { kind: "secure-server", v: 4, suite: 32, type: "commit-rejected", messageId: entry.messageId, reason: entry.reason! },
              );
            } else {
              this.deliverTo(effect.toDeviceId, {
                kind: "secure-server", v: 4, suite: 32, type: "host-transfer-authorized",
                fromHostDeviceId: entry.fromHostDeviceId, authorizationId: entry.authorizationId,
                offerMessageId: entry.offerMessageId, expiresAt: entry.expiresAt,
                ...(entry.policyEventId !== undefined && { policyEventId: entry.policyEventId }),
              });
            }
          }
          break;
        case "backlog-end":
          this.deliverTo(effect.toDeviceId, { kind: "secure-server", v: 4, suite: 32, type: "backlog-end", lastMessageId: effect.lastMessageId });
          break;
        case "room-state-snapshot":
          this.deliverTo(effect.toDeviceId, {
            kind: "secure-server", v: 4, suite: 32, type: "room-state-snapshot",
            hostDeviceId: effect.hostDeviceId, members: effect.members, pendingHostTransfer: effect.pendingHostTransfer,
          });
          break;
        case "host-transfer-authorized":
          this.deliverTo(effect.toDeviceId, {
            kind: "secure-server", v: 4, suite: 32, type: "host-transfer-authorized",
            fromHostDeviceId: effect.fromHostDeviceId, authorizationId: effect.authorizationId,
            offerMessageId: effect.offerMessageId, expiresAt: effect.expiresAt,
            ...(effect.policyEventId !== undefined && { policyEventId: effect.policyEventId }),
          });
          break;
        case "host-transfer-expired":
          for (const d of effect.deviceIds) {
            this.deliverTo(d, { kind: "secure-server", v: 4, suite: 32, type: "host-transfer-expired", authorizationId: effect.authorizationId });
          }
          break;
        case "fresh-admission-required":
          this.deliverTo(effect.deviceId, { kind: "secure-server", v: 4, suite: 32, type: "fresh-admission-required", deviceId: effect.deviceId });
          break;
        case "zombie-removal-required":
          for (const d of effect.toDeviceIds) {
            this.deliverTo(d, {
              kind: "secure-server", v: 4, suite: 32, type: "zombie-removal-required",
              deviceId: effect.deviceId, admissionCommitMessageId: effect.admissionCommitMessageId,
            });
          }
          break;
        case "member-lifecycle":
          for (const s of [...this.sockets]) {
            if (s.authenticated && s.deviceId) {
              this.deliverTo(s.deviceId, { kind: "secure-server", v: 4, suite: 32, type: "member-lifecycle", deviceId: effect.deviceId, status: effect.status });
            }
          }
          if (effect.status === "retired") this.forceDropDevice(effect.deviceId, 1000, "membership ended");
          break;
        case "host-changed":
          for (const s of [...this.sockets]) {
            if (s.authenticated && s.deviceId) {
              this.deliverTo(s.deviceId, { kind: "secure-server", v: 4, suite: 32, type: "host-changed", deviceId: effect.deviceId });
            }
          }
          break;
        case "room-retired":
          for (const s of [...this.sockets]) {
            if (s.authenticated && s.deviceId) {
              this.deliverTo(s.deviceId, { kind: "secure-server", v: 4, suite: 32, type: "room-retired" });
              s.ws._serverClose(1000, "room retired");
            }
          }
          break;
      }
    }
  }
}

interface ChaosClient {
  label: string;
  name: string;
  store: ParticipantStore;
  cryptoStore: ChaosCryptoStateStore;
  lockCoordinator: MemoryRoomCryptoLockCoordinator;
  controller: SecureRoomController;
  deviceId: () => string;
  chatTexts: () => string[];
  goOffline: () => Promise<void>;
  reopenController: () => SecureRoomController;
  close: () => Promise<void>;
}

function createClient(relay: ChaosRelay, label: string, name: string): ChaosClient {
  const store = createParticipantStore();
  let events = new ParticipantEvents();
  const cryptoStore = new ChaosCryptoStateStore();
  const lockCoordinator = new MemoryRoomCryptoLockCoordinator();
  const buildController = () => new SecureRoomController({
    store,
    events,
    cryptoStore,
    lockCoordinator,
    location: { protocol: "https:", host: "chaos.pillowfort.test" },
    recoveryStorage: null,
    createWebSocket: (url) => relay.createSocket(label, url),
  });
  let controller = buildController();
  const client: ChaosClient = {
    label,
    name,
    store,
    cryptoStore,
    lockCoordinator,
    get controller() { return controller; },
    deviceId: () => {
      const id = (controller as unknown as { engine?: { deviceId: string } | null }).engine?.deviceId;
      if (!id) throw new Error(`${label} has no engine yet`);
      return id;
    },
    chatTexts: () => store.getState().messages.filter((m) => m.kind === "chat").map((m) => m.text),
    goOffline: async () => {
      await controller.dispose();
    },
    reopenController: () => {
      events.clear();
      events = new ParticipantEvents();
      controller = buildController();
      return controller;
    },
    close: async () => {
      await controller.dispose();
      lockCoordinator.close();
      await cryptoStore.close();
      events.clear();
    },
  };
  return client;
}

async function setupMultiPartyRoom(names: string[]) {
  const roomId = generateRoomId();
  const roomSecret = generateRoomSecret();
  const relay = new ChaosRelay(roomId);
  const clients: ChaosClient[] = [];

  const host = createClient(relay, "host", names[0]);
  clients.push(host);
  const setupRes = await host.controller.setup({ roomId, roomSecret, displayName: names[0] });
  expect(setupRes.status).toBe("connected");

  for (let i = 1; i < names.length; i++) {
    const guest = createClient(relay, `guest-${i}`, names[i]);
    clients.push(guest);
    const joinPromise = guest.controller.join({ roomId, roomSecret, displayName: names[i] });
    await waitFor(() => host.store.getState().pendingAdmissions.length > 0, `host sees admission ${i}`);
    const admissionId = host.store.getState().pendingAdmissions[0].admissionId;
    host.controller.sendUiAction("admission-approve", { admissionId });
    const joinRes = await joinPromise;
    expect(joinRes.status).toBe("connected");
    await waitFor(
      () =>
        relay.state?.members.find((m) => m.deviceId === guest.deviceId())?.status === "active" &&
        host.store.getState().members.length === i + 1 &&
        guest.store.getState().members.length === i + 1,
      `guest ${i} active on host and guest`,
    );
  }
  // Wait for initial host-succession-policy to register and drain initial delivery-acks.
  if (names.length > 1) {
    await waitFor(
      () => relay.state?.hostSuccession !== undefined &&
        (relay.state?.members.every((m) => m.backlog.length === 0) ?? false),
      "initial succession policy registered and backlogs drained",
    );
  }
  return { roomId, roomSecret, relay, clients };
}

async function sendAndExpectChat(sender: ChaosClient, receivers: ChaosClient[], text: string): Promise<void> {
  sender.controller.sendUiAction("chat", { text });
  await waitFor(
    () => receivers.every((r) => r.chatTexts().includes(text)) && sender.chatTexts().includes(text),
    `chat delivered: ${text}`,
  );
  // Assert zero duplicate occurrences of this marker in any participant's transcript.
  for (const p of [sender, ...receivers]) {
    const count = p.chatTexts().filter((t) => t === text).length;
    expect(count, `${p.label} rendered duplicate chat "${text}"`).toBe(1);
  }
}

beforeAll(async () => {
  const wasmBytes = readFileSync(resolve(import.meta.dir, "../client/src/vendor/openmls/pillowfort_openmls_bg.wasm"));
  await initializeMls(wasmBytes);
});

describe("real-OpenMLS client engine + controller chaos verification", () => {
  it("isolates injected storage CAS and transient failures without emitting unpersisted frames or duplicating state", async () => {
    const { relay, clients } = await setupMultiPartyRoom(["Host", "Alice", "Bob"]);
    const [host, alice, bob] = clients;
    try {
      await sendAndExpectChat(alice, [host, bob], "before-storage-fault");

      // Inject a transient storage error on Alice's next outbound encrypt/persist.
      const sentBefore = (relay.observedSentByLabel.get("guest-1") ?? []).filter(
        (f) => f.kind === "relay" && f.relayKind === "application",
      ).length;
      alice.cryptoStore.failNext("storage-error", 1);
      alice.controller.sendUiAction("chat", { text: "must-not-escape-unpersisted" });
      await waitFor(() => alice.cryptoStore.injectedFailures === 1, "transient storage error triggered");
      await new Promise((r) => setTimeout(r, 150));

      const sentAfter = (relay.observedSentByLabel.get("guest-1") ?? []).filter(
        (f) => f.kind === "relay" && f.relayKind === "application",
      ).length;
      expect(sentAfter).toBe(sentBefore);
      expect(host.chatTexts()).not.toContain("must-not-escape-unpersisted");
      expect(bob.chatTexts()).not.toContain("must-not-escape-unpersisted");

      // Advance relay clock past Alice's unconsumed 15s grant so Bob can receive a fresh grant,
      // then inject a CAS conflict on Bob's next persist and verify fail-closed isolation.
      await relay.advanceClock(16_000);
      bob.cryptoStore.failNext("revision-conflict", 1);
      bob.controller.sendUiAction("chat", { text: "cas-conflict-blocked" });
      await waitFor(() => bob.cryptoStore.injectedFailures === 1, "CAS conflict triggered");
      await new Promise((r) => setTimeout(r, 150));
      expect(host.chatTexts()).not.toContain("cas-conflict-blocked");

      // Advance past Bob's unconsumed grant so Host and Alice can continue encrypted chat cleanly.
      await relay.advanceClock(16_000);
      await sendAndExpectChat(host, [alice], "after-storage-isolation");
      expect(alice.cryptoStore.commits).toBeGreaterThan(0);
    } finally {
      relay.outboundHook = null;
      await Promise.all(clients.map((c) => c.close()));
    }
  }, 30_000);

  it("recovers from dropped application-result and lost delivery-ack replay deduplication without duplicate display", async () => {
    const { roomId, roomSecret, relay, clients } = await setupMultiPartyRoom(["Host", "Alice", "Bob"]);
    const [host, alice, bob] = clients;
    const originalAliceId = alice.deviceId();
    const bobId = bob.deviceId();
    try {
      // Drain initial succession-policy delivery-acks before arming the wire-drop hooks.
      await waitFor(
        () => relay.state?.members.every((m) => m.backlog.length === 0) ?? false,
        "initial backlogs drained before fault injection",
      );

      let droppedAliceResult = false;
      let droppedBobAck = false;
      relay.outboundHook = (deviceId, frame) => {
        if (deviceId === originalAliceId && frame.type === "application-result" && !droppedAliceResult) {
          droppedAliceResult = true;
          return "drop-and-close";
        }
        return "deliver";
      };
      relay.inboundHook = (deviceId, frame) => {
        // Bob persists "result-dropped-on-wire" locally, then loses its delivery-ack on the wire before the relay sees it.
        if (deviceId === bobId && frame.kind === "delivery-ack" && !droppedBobAck &&
            bob.chatTexts().includes("result-dropped-on-wire")) {
          droppedBobAck = true;
          return "drop-and-close";
        }
        return "accept";
      };

      alice.controller.sendUiAction("chat", { text: "result-dropped-on-wire" });
      await waitFor(() => droppedAliceResult && host.chatTexts().includes("result-dropped-on-wire"), "host applied before Alice drop");
      await waitFor(() => droppedBobAck && bob.chatTexts().includes("result-dropped-on-wire"), "bob persisted locally before losing delivery-ack");

      relay.outboundHook = null;
      relay.inboundHook = null;

      // Cold-restart both Alice (dropped application-result) and Bob (lost delivery-ack -> relay replays duplicate delivery!).
      await alice.goOffline();
      await bob.goOffline();
      await waitFor(
        () =>
          relay.state?.members.find((m) => m.deviceId === originalAliceId)?.status === "disconnected" &&
          relay.state?.members.find((m) => m.deviceId === bobId)?.status === "disconnected",
        "Alice and Bob disconnected on relay before cold restart",
      );
      const [resumedAlice, resumedBob] = await Promise.all([
        alice.reopenController().join({ roomId, roomSecret, displayName: "Alice" }),
        bob.reopenController().join({ roomId, roomSecret, displayName: "Bob" }),
      ]);
      expect(resumedAlice.status).toBe("connected");
      expect(resumedBob.status).toBe("connected");
      expect(alice.deviceId()).toBe(originalAliceId);
      expect(bob.deviceId()).toBe(bobId);
      // Both must complete replay and clear their relay backlogs (Alice reconciles her dropped
      // application-result; Bob deduplicates his replayed delivery via already-processed).
      await waitFor(
        () =>
          relay.state?.members.find((m) => m.deviceId === originalAliceId)?.status === "active" &&
          relay.state?.members.find((m) => m.deviceId === bobId)?.status === "active" &&
          relay.state?.members.find((m) => m.deviceId === originalAliceId)?.backlog.length === 0 &&
          relay.state?.members.find((m) => m.deviceId === bobId)?.backlog.length === 0,
        () => `Alice and Bob completed replay (members=${JSON.stringify(relay.state?.members.map((m) => ({ id: m.deviceId, st: m.status, bl: m.backlog.length, rp: m.resumePhase })))}, errs=${JSON.stringify(relay.errorLog)}, closes=${JSON.stringify(relay.closeLog)}, aliceErr=${alice.store.getState().errorMessage}, bobErr=${bob.store.getState().errorMessage})`,
        10_000,
      );
      expect(alice.chatTexts().filter((t) => t === "result-dropped-on-wire").length).toBeLessThanOrEqual(1);
      expect(bob.chatTexts().filter((t) => t === "result-dropped-on-wire").length).toBeLessThanOrEqual(1);

      await sendAndExpectChat(alice, [host, bob], "post-resume-bidirectional");
      await sendAndExpectChat(host, [alice, bob], "host-ack-after-alice-resume");
    } finally {
      relay.outboundHook = null;
      relay.inboundHook = null;
      await Promise.all(clients.map((c) => c.close()));
    }
  }, 30_000);

  it("recovers an offline guest across two consecutive consent-based host transfers with an interrupted mid-replay socket drop", async () => {
    const { roomId, roomSecret, relay, clients } = await setupMultiPartyRoom(["HostA", "GuestB", "GuestC", "GuestD"]);
    const [hostA, guestB, guestC, guestD] = clients;
    try {
      await sendAndExpectChat(guestD, [hostA, guestB, guestC], "before-double-succession");
      const originalGuestDId = guestD.deviceId();

      // GuestD goes completely offline (tab closed, durable store retained) before either host transfer.
      await guestD.goOffline();
      await waitFor(
        () => relay.state?.members.find((m) => m.deviceId === originalGuestDId)?.status === "disconnected",
        "GuestD disconnected",
      );

      // Transfer 1: HostA disappears -> GuestB explicitly accepts -> removes HostA -> publishes B's policy.
      await hostA.goOffline();
      await waitFor(() => guestB.store.getState().hostOffer !== null, "GuestB offered host role");
      guestB.controller.sendUiAction("accept-host");
      await waitFor(
        () =>
          relay.state?.hostDeviceId === guestB.deviceId() &&
          relay.state?.pendingZombieRemovals.length === 0 &&
          relay.state?.hostSuccession?.event.deviceId === guestB.deviceId(),
        "GuestB took host, removed HostA, published policy",
      );

      // Transfer 2: GuestB disappears -> GuestC explicitly accepts -> removes GuestB -> publishes C's policy.
      await guestB.goOffline();
      await waitFor(() => guestC.store.getState().hostOffer !== null, "GuestC offered host role");
      guestC.controller.sendUiAction("accept-host");
      await waitFor(
        () =>
          relay.state?.hostDeviceId === guestC.deviceId() &&
          relay.state?.pendingZombieRemovals.length === 0 &&
          relay.state?.hostSuccession?.event.deviceId === guestC.deviceId(),
        "GuestC took host, removed GuestB, published policy",
      );

      // GuestD returns, but the first resume is severed mid-replay right after the first replayed relay frame!
      let severedMidReplay = false;
      relay.outboundHook = (deviceId, frame) => {
        if (deviceId === originalGuestDId && frame.type === "relay" && !severedMidReplay) {
          severedMidReplay = true;
          return "drop-and-close";
        }
        return "deliver";
      };
      const interruptedPromise = guestD.reopenController().join({ roomId, roomSecret, displayName: "GuestD" });
      await waitFor(() => severedMidReplay, "mid-replay cut triggered");
      await guestD.goOffline();
      await interruptedPromise.catch(() => {});

      // Second resume succeeds cleanly on the exact same device ID and reconciles both transfers & final 2-member roster.
      relay.outboundHook = null;
      const recovered = await guestD.reopenController().join({ roomId, roomSecret, displayName: "GuestD" });
      expect(recovered.status).toBe("connected");
      expect(guestD.deviceId()).toBe(originalGuestDId);
      await waitFor(
        () =>
          relay.state?.members.find((m) => m.deviceId === originalGuestDId)?.status === "active" &&
          guestD.store.getState().members.length === 2 &&
          guestC.store.getState().members.length === 2 &&
          guestC.store.getState().isHost === true &&
          guestD.store.getState().isHost === false &&
          (guestD.controller as unknown as { engine?: { state: { hostDeviceId: string } } }).engine?.state.hostDeviceId === guestC.deviceId(),
        () => `GuestD reconciled final roster (relayStatus=${relay.state?.members.find((m) => m.deviceId === originalGuestDId)?.status}, dMembers=${JSON.stringify(guestD.store.getState().members)}, relayErrs=${JSON.stringify(relay.errorLog)})`,
        10_000,
      );

      await sendAndExpectChat(guestD, [guestC], "guestD-after-two-transfers");
      await sendAndExpectChat(guestC, [guestD], "guestC-reply-to-guestD");
    } finally {
      relay.outboundHook = null;
      await Promise.all(clients.map((c) => c.close()));
    }
  }, 45_000);

  it("cleans up a post-Add abandoned admission via zombie removal and admits a fresh post-handoff newcomer", async () => {
    const { roomId, roomSecret, relay, clients } = await setupMultiPartyRoom(["Host", "Alice"]);
    const [host, alice] = clients;
    const abandoned = createClient(relay, "abandoned-joiner", "Ghost");
    const newcomer = createClient(relay, "newcomer", "Charlie");
    clients.push(abandoned, newcomer);
    try {
      // Drop Welcome to the abandoned joiner so Add commits on Host+Alice but Ghost never activates.
      let droppedWelcome = false;
      relay.outboundHook = (deviceId, frame) => {
        if (frame.type === "relay" && frame.frame.relayKind === "welcome") {
          droppedWelcome = true;
          return "drop-and-close";
        }
        return "deliver";
      };

      const abandonedJoin = abandoned.controller.join({ roomId, roomSecret, displayName: "Ghost" });
      await waitFor(() => host.store.getState().pendingAdmissions.length > 0, "host sees Ghost admission");
      host.controller.sendUiAction("admission-approve", {
        admissionId: host.store.getState().pendingAdmissions[0].admissionId,
      });
      await waitFor(() => droppedWelcome, "Welcome dropped to Ghost");
      relay.outboundHook = null;
      await abandoned.goOffline();
      await abandonedJoin.catch(() => {});

      // Advance clock past admission TTL so relay schedules a historical zombie removal marker for Ghost.
      await relay.advanceClock(SECURE_ADMISSION_TTL_MS_V4 + 2_000);
      await waitFor(
        () =>
          relay.state?.pendingZombieRemovals.length === 0 &&
          relay.state?.members.filter((m) => m.status === "active").length === 2 &&
          host.store.getState().members.length === 2 &&
          alice.store.getState().members.length === 2,
        () => `Host completed zombie removal (zombies=${JSON.stringify(relay.state?.pendingZombieRemovals)}, errs=${JSON.stringify(relay.errorLog)})`,
        10_000,
      );

      // Now Host hands off to Alice; Alice exports a successor-pinned invite and admits Charlie!
      host.controller.sendUiAction("toss-pillow", { target: alice.name });
      await waitFor(() => alice.store.getState().hostOffer !== null, "Alice received manual toss");
      alice.controller.sendUiAction("accept-host");
      await waitFor(
        () => alice.store.getState().isHost === true && relay.state?.hostDeviceId === alice.deviceId(),
        "Alice became host locally and on relay",
      );

      // Mirror JoinScreen/agentStore behavior: UI populates password in GameStore before exportInvitationUrl().
      alice.store.getState().setPassword(roomSecret);
      const inviteUrl = alice.controller.exportInvitationUrl("https://chaos.pillowfort.test");
      const parsed = parseRoomInvitationUrl(inviteUrl, "https://chaos.pillowfort.test");
      expect(parsed).not.toBeNull();
      expect(parsed!.hostPin).toBeDefined();
      const charlieJoin = newcomer.controller.join({
        roomId: parsed!.roomId,
        roomSecret: parsed!.roomSecret,
        hostPin: parsed!.hostPin,
        displayName: "Charlie",
      });
      await waitFor(
        () => alice.store.getState().pendingAdmissions.length > 0,
        () => `Alice sees Charlie (aliceHost=${alice.store.getState().isHost}, aliceMembers=${JSON.stringify(alice.store.getState().members)}, relayMembers=${JSON.stringify(relay.state?.members.map(m => ({ id: m.deviceId, st: m.status, adm: m.admissionId })))}, errs=${JSON.stringify(relay.errorLog)}, closes=${JSON.stringify(relay.closeLog)})`,
      );
      alice.controller.sendUiAction("admission-approve", {
        admissionId: alice.store.getState().pendingAdmissions[0].admissionId,
      });
      expect((await charlieJoin).status).toBe("connected");
      await waitFor(
        () => newcomer.store.getState().members.length === 3 && alice.store.getState().members.length === 3,
        "Charlie active under successor host Alice",
      );

      await sendAndExpectChat(newcomer, [host, alice], "charlie-after-zombie-and-handoff");
    } finally {
      relay.outboundHook = null;
      await Promise.all(clients.map((c) => c.close()));
    }
  }, 45_000);

  it("converges under a seeded randomized schedule of concurrent chats, stale replay boundaries, cold restarts, and manual re-offer after decline", async () => {
    const rng = mulberry32(42);
    const { roomId, roomSecret, relay, clients } = await setupMultiPartyRoom(["Host", "Alice", "Bob"]);
    const [host, alice, bob] = clients;
    try {
      const expectedMessages: string[] = [];
      for (let i = 0; i < 12; i++) {
        const victim = i === 4 ? alice : i === 8 ? bob : null;
        // Pick a sender that is not about to close its tab before encrypting this draft.
        const eligibleSenders = victim ? clients.filter((c) => c !== victim) : clients;
        const sender = eligibleSenders[Math.floor(rng() * eligibleSenders.length)];
        const text = `chaos-msg-${i}`;
        expectedMessages.push(text);
        sender.controller.sendUiAction("chat", { text });

        // Periodically cold-restart a non-host participant while concurrent chats remain in flight
        // (exercising fresh replay boundary recovery if a chat lands during replay).
        if (victim) {
          const victimId = victim.deviceId();
          // Ensure any earlier drafts queued by this victim have reached Host before closing its tab.
          await waitFor(
            () => expectedMessages.slice(0, -1).every((m) => host.chatTexts().includes(m)),
            `prior messages settled before ${victim.label} offline`,
            10_000,
          );
          await victim.goOffline();
          await waitFor(
            () => relay.state?.members.find((m) => m.deviceId === victimId)?.status === "disconnected",
            `${victim.label} dropped`,
          );
          const resumed = await victim.reopenController().join({ roomId, roomSecret, displayName: victim.name });
          expect(resumed, `resume result: ${JSON.stringify(resumed)}, errors=${JSON.stringify(relay.errorLog)}`).toMatchObject({ status: "connected" });
          expect(victim.deviceId()).toBe(victimId);
          // Wait until victim completes replay (including any automatic stale-boundary retry).
          await waitFor(
            () => relay.state?.members.find((m) => m.deviceId === victimId)?.status === "active",
            `${victim.label} active after replay`,
            10_000,
          );
        }
      }

      // Host stayed live the entire time, so Host must have received every randomized chat exactly once
      // (cold-restarted guests intentionally clear live-only UI chat history on tab reload).
      await waitFor(
        () => expectedMessages.every((m) => host.chatTexts().includes(m)),
        () => `host received all randomized chats (got=${host.chatTexts().length}/${expectedMessages.length}, errs=${JSON.stringify(relay.errorLog)})`,
        10_000,
      );
      for (const msg of expectedMessages) {
        expect(host.chatTexts().filter((t) => t === msg), `host count for ${msg}`).toHaveLength(1);
      }

      // Exercise voluntary decline followed by immediate re-offer & acceptance (issue #18 path).
      host.controller.sendUiAction("toss-pillow", { target: alice.name });
      await waitFor(
        () => alice.store.getState().hostOffer !== null,
        () => `first manual offer (hostErr=${host.store.getState().error}, aliceErr=${alice.store.getState().error}, pendingTransfer=${JSON.stringify(relay.state?.pendingHostTransfer)}, relayErrs=${JSON.stringify(relay.errorLog)})`,
        10_000,
      );
      alice.controller.sendUiAction("reject-host");
      await waitFor(() => alice.store.getState().hostOffer === null && relay.state?.pendingHostTransfer === null, "first offer declined");

      host.controller.sendUiAction("toss-pillow", { target: bob.name });
      await waitFor(() => bob.store.getState().hostOffer !== null, "re-offer to Bob");
      bob.controller.sendUiAction("accept-host");
      await waitFor(() => relay.state?.hostDeviceId === bob.deviceId(), "Bob accepted re-offer");

      await sendAndExpectChat(bob, [host, alice], "final-convergence-marker");

      // Every participant must converge on exact roster, host authority, and post-handoff chat.
      for (const client of clients) {
        expect([...client.store.getState().members].sort()).toEqual(["Alice", "Bob", "Host"]);
        expect(client.store.getState().isHost).toBe(client === bob);
        expect(
          (client.controller as unknown as { engine?: { state: { hostDeviceId: string } } }).engine?.state.hostDeviceId,
        ).toBe(bob.deviceId());
        expect(client.chatTexts().filter((t) => t === "final-convergence-marker")).toHaveLength(1);
      }
    } finally {
      relay.outboundHook = null;
      relay.inboundHook = null;
      await Promise.all(clients.map((c) => c.close()));
    }
  }, 45_000);

  it("automatically retries resume with a fresh boundary when concurrent traffic supersedes backlog-end", async () => {
    const { roomId, roomSecret, relay, clients } = await setupMultiPartyRoom(["Host", "Alice"]);
    const [host, alice] = clients;
    const aliceId = alice.deviceId();
    try {
      await alice.goOffline();
      await waitFor(
        () => relay.state?.members.find((m) => m.deviceId === aliceId)?.status === "disconnected",
        "Alice offline",
      );

      // The instant Alice receives backlog-end (before her resume-complete reaches the relay),
      // Host sends a new encrypted chat that appends to Alice's relay backlog, forcing the relay
      // to reject Alice's stale resume-complete with invalid-reference!
      let injectedConcurrentChat = false;
      relay.outboundHook = (deviceId, frame) => {
        if (deviceId === aliceId && frame.type === "backlog-end" && !injectedConcurrentChat) {
          injectedConcurrentChat = true;
          host.controller.sendUiAction("chat", { text: "superseded-backlog-end-message" });
        }
        return "deliver";
      };

      const resumed = await alice.reopenController().join({ roomId, roomSecret, displayName: "Alice" });
      expect(resumed.status).toBe("connected");
      await waitFor(() => injectedConcurrentChat, "concurrent chat sent at backlog-end");

      // Alice must NOT terminate on invalid-reference; she must reconnect, replay the new message, and become active!
      await waitFor(
        () =>
          relay.state?.members.find((m) => m.deviceId === aliceId)?.status === "active" &&
          alice.chatTexts().includes("superseded-backlog-end-message"),
        () => `Alice recovered stale replay boundary (relayStatus=${relay.state?.members.find((m) => m.deviceId === aliceId)?.status}, errs=${JSON.stringify(relay.errorLog)}, closes=${JSON.stringify(relay.closeLog)})`,
        10_000,
      );
      expect(alice.deviceId()).toBe(aliceId);
      await sendAndExpectChat(alice, [host], "alice-healthy-after-stale-boundary-retry");
    } finally {
      relay.outboundHook = null;
      relay.inboundHook = null;
      await Promise.all(clients.map((c) => c.close()));
    }
  }, 30_000);

  it("recovers a pending joiner whose socket drops right on Welcome delivery and activates after idempotent reconnect", async () => {
    const { roomId, roomSecret, relay, clients } = await setupMultiPartyRoom(["Host", "Alice"]);
    const [host, alice] = clients;
    const reconnecter = createClient(relay, "reconnecting-joiner", "Dana");
    clients.push(reconnecter);
    try {
      let droppedWelcome = false;
      relay.outboundHook = (_deviceId, frame) => {
        if (frame.type === "relay" && frame.frame.relayKind === "welcome" && !droppedWelcome) {
          droppedWelcome = true;
          return "drop-and-close";
        }
        return "deliver";
      };

      const joinPromise = reconnecter.controller.join({ roomId, roomSecret, displayName: "Dana" });
      await waitFor(() => host.store.getState().pendingAdmissions.length > 0, "host sees Dana admission");
      host.controller.sendUiAction("admission-approve", {
        admissionId: host.store.getState().pendingAdmissions[0].admissionId,
      });

      // Wait for Welcome to drop and sever Dana's socket while Host continues sending bootstrap.
      await waitFor(() => droppedWelcome, "Welcome dropped to Dana");
      relay.outboundHook = null;

      // Host must NOT fail-closed on invalid-admission, and Dana must reconnect idempotently,
      // receive replayed Welcome + bootstrap + deferred proofGrant, submit join-proof, and activate!
      const joinRes = await joinPromise;
      expect(joinRes.status).toBe("connected");
      await waitFor(
        () =>
          relay.state?.members.find((m) => m.deviceId === reconnecter.deviceId())?.status === "active" &&
          host.store.getState().members.length === 3 &&
          alice.store.getState().members.length === 3 &&
          reconnecter.store.getState().members.length === 3,
        () => `Dana activated after Welcome drop (relayMembers=${JSON.stringify(relay.state?.members.map((m) => ({ id: m.deviceId, st: m.status, ph: m.pendingPhase, pg: !!m.proofGrant, bl: m.backlog.length })))}, errs=${JSON.stringify(relay.errorLog)}, closes=${JSON.stringify(relay.closeLog)})`,
        12_000,
      );

      await sendAndExpectChat(reconnecter, [host, alice], "dana-after-welcome-drop-reconnect");
      await sendAndExpectChat(alice, [host, reconnecter], "alice-to-dana-after-reconnect");
    } finally {
      relay.outboundHook = null;
      relay.inboundHook = null;
      await Promise.all(clients.map((c) => c.close()));
    }
  }, 30_000);

  it("survives joiner disconnect between join-proof and host activate, and peer snapshot reconciliation while a pending joiner is disconnected", async () => {
    const { roomId, roomSecret, relay, clients } = await setupMultiPartyRoom(["Host", "Alice"]);
    const [host, alice] = clients;
    const newcomer = createClient(relay, "post-proof-drop-joiner", "Eve");
    clients.push(newcomer);
    try {
      // Phase A: Drop Welcome to Eve so she is transiently disconnected pre-proof,
      // then cold-restart Alice so Alice receives a room-state-snapshot showing Eve as "disconnected"
      // while Alice still holds an unresolved pendingAdmissionBarrier for Eve!
      let droppedWelcome = false;
      let droppedPostProof = false;
      relay.outboundHook = (_deviceId, frame) => {
        if (frame.type === "relay" && frame.frame.relayKind === "welcome" && !droppedWelcome) {
          droppedWelcome = true;
          return "drop-and-close";
        }
        // Phase B: Once Eve reconnects and sends join-proof, sever Eve's socket right before Host sends activate.
        if (frame.type === "admission-proof-preview" && !droppedPostProof) {
          droppedPostProof = true;
          const eveId = newcomer.deviceId();
          relay.forceDropDevice(eveId, 1006, "drop right after join-proof");
        }
        return "deliver";
      };

      const joinPromise = newcomer.controller.join({ roomId, roomSecret, displayName: "Eve" });
      await waitFor(() => host.store.getState().pendingAdmissions.length > 0, "host sees Eve admission");
      host.controller.sendUiAction("admission-approve", {
        admissionId: host.store.getState().pendingAdmissions[0].admissionId,
      });
      await waitFor(() => droppedWelcome, "Welcome dropped to Eve");

      // Wait for Eve to be disconnected on relay, then cold-restart Alice to test room-state-snapshot reconciliation.
      const aliceId = alice.deviceId();
      await waitFor(
        () => relay.state?.members.some((m) => m.admissionId !== null && m.status === "disconnected") ?? false,
        "Eve disconnected pre-proof",
      );
      await alice.goOffline();
      await waitFor(
        () => relay.state?.members.find((m) => m.deviceId === aliceId)?.status === "disconnected",
        "Alice disconnected during pending admission",
      );
      const resumedAlice = await alice.reopenController().join({ roomId, roomSecret, displayName: "Alice" });
      expect(resumedAlice.status).toBe("connected");
      await waitFor(
        () => relay.state?.members.find((m) => m.deviceId === aliceId)?.status === "active",
        () => `Alice survived room-state-snapshot (alice=${JSON.stringify(relay.state?.members.find((m) => m.deviceId === aliceId))}, eve=${JSON.stringify(relay.state?.members.find((m) => m.admissionId !== null))}, errs=${JSON.stringify(relay.errorLog)}, closes=${JSON.stringify(relay.closeLog)}, aliceStoreErr=${alice.store.getState().errorMessage})`,
        3_000,
      );

      // Phase B completes automatically: Eve reconnects, submits join-proof, gets severed before Host's activate,
      // Host activates disconnected Eve cleanly (no invalid-admission protocolClose!), and Eve resumes as active!
      const joinRes = await joinPromise;
      expect(joinRes.status).toBe("connected");
      await waitFor(() => droppedPostProof, "Eve severed right after join-proof");
      relay.outboundHook = null;

      await waitFor(
        () =>
          relay.state?.members.find((m) => m.deviceId === newcomer.deviceId())?.status === "active" &&
          host.store.getState().members.length === 3 &&
          alice.store.getState().members.length === 3 &&
          newcomer.store.getState().members.length === 3,
        () => `Eve resumed as active after post-proof disconnect (members=${JSON.stringify(relay.state?.members.map((m) => ({ id: m.deviceId, st: m.status, rs: m.resumeStatus, adm: m.admissionId })))}, errs=${JSON.stringify(relay.errorLog)})`,
        15_000,
      );

      await sendAndExpectChat(newcomer, [host, alice], "eve-after-post-proof-activate-and-resume");
      await sendAndExpectChat(host, [alice, newcomer], "host-healthy-after-disconnected-activate");
    } finally {
      relay.outboundHook = null;
      relay.inboundHook = null;
      await Promise.all(clients.map((c) => c.close()));
    }
  }, 45_000);
});

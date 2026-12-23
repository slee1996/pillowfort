import { describe, expect, it } from "bun:test";
import { ML_DSA_44_SIGNATURE_BYTES, mlDsa44PublicKeyFromSeed, mlDsa44SignWithSeed } from "../src/mlDsa44";
import { canonicalBase64UrlV4, signSecureApplicationEventV4 } from "../src/applicationEventsV4";
import {
  SECURE_ACTIVE_DISCONNECT_GRACE_MS_V4,
  SECURE_ADMISSION_TTL_MS_V4,
  exportSecureRelayStateV4,
  importSecureRelayStateV4,
  type SecureBacklogEntryV4,
  type SecureClientFrameV4,
  type SecureLogicalOrderGrantV4,
  type SecureRelayActorV4,
  type SecureRelayStateV4,
  type SecureRelayTransitionV4,
} from "../src/secureRelayV4";
import {
  advanceSecureRelayV4,
  createSecureRelayStateV4,
  disconnectSecureRelayDeviceV4,
  reduceSecureRelayV4,
} from "../verification/relay-conformance";
import type { SecureRelayEnvelopeV4 } from "../src/protocolV4";
import { ROOM_INVITATION_AUTH_KDF_V4 } from "../src/roomInvitationAuthV4";
import {
  roomInvitationKeyPackageDigestV4,
  type RoomInvitationMemberBindingModeV4,
  type RoomInvitationMemberBindingV4,
} from "../src/roomInvitationMemberBindingV4";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeIds(seed: number) {
  let n = seed * 100_000 + 1;
  return (bytes = 16): string => {
    const out = new Uint8Array(bytes);
    new DataView(out.buffer).setUint32(bytes - 4, n++);
    return canonicalBase64UrlV4(out);
  };
}

function entryId(entry: SecureBacklogEntryV4): string {
  if (entry.kind === "relay") return entry.frame.envelope.messageId;
  if (entry.kind === "host-transfer-authorization") return entry.authorizationId;
  return entry.messageId;
}

function envelope(
  roomInstance: string,
  messageId: string,
  route: "group" | "device",
  payload: string,
  to?: string,
): SecureRelayEnvelopeV4 {
  return to === undefined
    ? { v: 4, suite: 32, roomInstance, messageId, route, payload }
    : { v: 4, suite: 32, roomInstance, messageId, route, to, payload };
}

interface DeviceRecord {
  deviceId: string;
  secretKey: Uint8Array;
  publicKey: string;
  connectionId: string;
  staleConnectionIds: string[];
  keyPackage: string;
  seq: number;
  lastSentFrame: SecureClientFrameV4 | null;
  capturedReplayEnd: string | null;
  everRetired: boolean;
}

async function makeDevice(ids: ReturnType<typeof makeIds>, index: number): Promise<DeviceRecord> {
  const secretKey = new Uint8Array(32);
  secretKey[0] = (index & 0xff) || 1;
  secretKey[31] = ((index * 37) & 0xff) || 7;
  const publicKey = canonicalBase64UrlV4(mlDsa44PublicKeyFromSeed(secretKey));
  return {
    deviceId: ids(),
    secretKey,
    publicKey,
    connectionId: ids(),
    staleConnectionIds: [],
    keyPackage: ids(8),
    seq: 1,
    lastSentFrame: null,
    capturedReplayEnd: null,
    everRetired: false,
  };
}

async function makeBinding(
  mode: RoomInvitationMemberBindingModeV4,
  roomInstance: string,
  device: DeviceRecord,
  admissionId: string,
  ids: ReturnType<typeof makeIds>,
): Promise<RoomInvitationMemberBindingV4> {
  return {
    v: 4,
    kdf: ROOM_INVITATION_AUTH_KDF_V4,
    mode,
    roomId: "fuzz-room",
    roomInstance,
    deviceId: device.deviceId,
    admissionId,
    signaturePublicKey: device.publicKey,
    keyPackageDigest: await roomInvitationKeyPackageDigestV4(device.keyPackage),
    proof: ids(ML_DSA_44_SIGNATURE_BYTES),
  };
}

function assertGlobalInvariants(
  before: SecureRelayStateV4,
  after: SecureRelayStateV4,
  devices: Map<string, DeviceRecord>,
  explicitConsentLedger: Set<string>,
  stepLabel: string,
): void {
  const ctx = `[${stepLabel} rev=${after.revision}]`;

  // Monotonicity & strict serialization round-trip.
  expect(after.revision, ctx).toBe(before.revision + 1);
  expect(after.roomInstance, ctx).toBe(before.roomInstance);
  expect(after.nextLogicalOrder, ctx).toBeGreaterThanOrEqual(before.nextLogicalOrder);
  expect(after.nextMemberOrder, ctx).toBeGreaterThanOrEqual(before.nextMemberOrder);
  expect(after.clockHighWater, ctx).toBeGreaterThanOrEqual(before.clockHighWater);
  const rehydrated = importSecureRelayStateV4(exportSecureRelayStateV4(after));
  expect(rehydrated, `${ctx} round-trip`).toEqual(JSON.parse(JSON.stringify(after)));

  // Append-only, duplicate-free KeyPackage digest history.
  expect(
    after.recentKeyPackageDigests.slice(0, before.recentKeyPackageDigests.length),
    `${ctx} keypackage prefix`,
  ).toEqual(before.recentKeyPackageDigests);
  expect(
    new Set(after.recentKeyPackageDigests).size,
    `${ctx} unique keypackage digests`,
  ).toBe(after.recentKeyPackageDigests.length);

  // Member lifecycle invariants.
  const seenDevices = new Set<string>();
  const utf8 = new TextEncoder();
  for (const m of after.members) {
    expect(seenDevices.has(m.deviceId), `${ctx} duplicate member`).toBe(false);
    seenDevices.add(m.deviceId);
    const rec = devices.get(m.deviceId);
    if (rec?.everRetired) {
      expect(m.status, `${ctx} retired member resurrected`).toBe("retired");
    }
    if (m.status === "retired" && rec) rec.everRetired = true;
    if (m.status === "active") {
      expect(m.admissionId, `${ctx} active member has admissionId`).toBeNull();
      expect(m.pendingPhase, `${ctx} active member has pendingPhase`).toBeNull();
      expect(m.resumePhase, `${ctx} active member in replay`).toBeNull();
    }
    const expectedBytes = m.backlog.reduce(
      (sum, entry) => sum + utf8.encode(JSON.stringify(entry)).byteLength,
      0,
    );
    expect(m.backlogBytes, `${ctx} backlog byte accounting`).toBe(expectedBytes);
  }

  // Zombie removal uniqueness.
  const markerKeys = after.pendingZombieRemovals.map(
    (z) => `${z.deviceId}/${z.admissionCommitMessageId}`,
  );
  expect(new Set(markerKeys).size, `${ctx} unique zombie markers`).toBe(markerKeys.length);

  // Authority & consent invariants.
  if (after.lifecycle === "open") {
    expect(after.hostDeviceId, `${ctx} open room missing host`).not.toBeNull();
    const host = after.members.find((m) => m.deviceId === after.hostDeviceId);
    expect(host, `${ctx} host absent from members`).toBeDefined();
    expect(host!.status, `${ctx} retired host on open room`).not.toBe("retired");
    if (after.hostSuccession) {
      expect(after.hostSuccession.event.deviceId, `${ctx} policy signer must be current host`).toBe(
        after.hostDeviceId,
      );
    }
    if (before.hostDeviceId !== after.hostDeviceId) {
      // Every live host switch must have been backed by an explicit signed acceptance.
      expect(
        explicitConsentLedger.has(`${after.revision}:${after.hostDeviceId}`),
        `${ctx} host switched from ${before.hostDeviceId} to ${after.hostDeviceId} without recorded explicit consent`,
      ).toBe(true);
      // Old policy must be invalidated on authority switch.
      expect(after.hostSuccession, `${ctx} old policy survived host switch`).toBeUndefined();
    }
  } else {
    // Retired room invariants.
    expect(after.pendingHostTransfer, `${ctx} retired room kept pendingHostTransfer`).toBeNull();
    expect(after.currentGrant, `${ctx} retired room kept currentGrant`).toBeNull();
    for (const m of after.members) {
      expect(m.connectionId, `${ctx} retired room kept socket`).toBeNull();
    }
  }

  // Single current grant coherence.
  if (after.currentGrant) {
    const holder = after.members.find((m) => m.deviceId === after.currentGrant!.deviceId);
    expect(holder, `${ctx} grant holder missing`).toBeDefined();
    expect(holder!.status, `${ctx} grant holder not active`).toBe("active");
    expect(holder!.connectionId, `${ctx} grant socket mismatch`).toBe(
      after.currentGrant.connectionId,
    );
    expect(after.currentGrant.logicalOrder, `${ctx} grant order mismatch`).toBe(
      after.nextLogicalOrder,
    );
  }
}

async function runSeededFuzz(seed: number, steps: number) {
  const rng = mulberry32(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)];
  const ids = makeIds(seed);
  const roomInstance = ids();
  let now = 10_000;
  let deviceSeq = 1;
  const devices = new Map<string, DeviceRecord>();
  const founder = await makeDevice(ids, deviceSeq++);
  devices.set(founder.deviceId, founder);

  const setupReq = ids();
  const initial = await createSecureRelayStateV4(
    { deviceId: founder.deviceId, connectionId: founder.connectionId, authentication: "invitation" },
    {
      kind: "setup",
      requestId: setupReq,
      signaturePublicKey: founder.publicKey,
      hello: {
        v: 4,
        suite: 32,
        roomInstance,
        deviceId: founder.deviceId,
        keyPackage: founder.keyPackage,
      },
      memberBinding: await makeBinding("founder", roomInstance, founder, setupReq, ids),
    },
    now,
  );
  if (!initial.ok) throw new Error(`setup failed: ${initial.code}`);
  let state = initial.state;

  const explicitConsentLedger = new Set<string>();
  const admittedKeyPackages: string[] = [founder.keyPackage];
  const stats = {
    accepted: 0,
    rejected: 0,
    adversarialRejected: 0,
    hostSwitches: 0,
    admissionsCompleted: 0,
    resumesCompleted: 0,
    zombieRemovalsCompleted: 0,
    roomRetired: false,
  };

  let lastManualOfferMsgId: string | null = null;
  let lastManualOfferTarget: string | null = null;

  const applyTransition = async (
    label: string,
    fn: () => Promise<SecureRelayTransitionV4> | SecureRelayTransitionV4,
    options?: { expectReject?: boolean; recordConsentFor?: string },
  ): Promise<SecureRelayTransitionV4> => {
    const prev = state;
    if (options?.recordConsentFor) {
      explicitConsentLedger.add(`${prev.revision + 1}:${options.recordConsentFor}`);
    }
    const res = await fn();
    if (options?.expectReject) {
      expect(res.ok, `[seed=${seed} ${label}] expected adversarial rejection, got ok`).toBe(false);
      stats.adversarialRejected++;
      stats.rejected++;
      return res;
    }
    if (res.ok) {
      assertGlobalInvariants(prev, res.state, devices, explicitConsentLedger, `${seed}:${label}`);
      if (prev.lifecycle === "open" && res.state.lifecycle === "open" && prev.hostDeviceId !== res.state.hostDeviceId) {
        stats.hostSwitches++;
      }
      if (res.state.lifecycle === "retired") stats.roomRetired = true;
      state = res.state;
      stats.accepted++;
    } else {
      stats.rejected++;
    }
    return res;
  };

  const wireGrant = (g: NonNullable<SecureRelayStateV4["currentGrant"]>): SecureLogicalOrderGrantV4 => ({
    v: g.v,
    suite: g.suite,
    roomInstance: g.roomInstance,
    requestId: g.requestId,
    tokenId: g.tokenId,
    deviceId: g.deviceId,
    logicalOrder: g.logicalOrder,
    expiresAt: g.expiresAt,
  });

  const actorFor = (deviceId: string, connOverride?: string): SecureRelayActorV4 => {
    const rec = devices.get(deviceId)!;
    const member = state.members.find((m) => m.deviceId === deviceId);
    const conn = connOverride ?? member?.connectionId ?? rec.connectionId;
    return {
      deviceId,
      connectionId: conn,
      authentication: member?.status === "pending" && member.admissionId !== null ? "invitation" : "device",
    };
  };

  for (let step = 0; step < steps && state.lifecycle === "open"; step++) {
    now += 1 + Math.floor(rng() * 120);
    const hostMember = state.members.find((m) => m.deviceId === state.hostDeviceId) ?? null;
    const activeConnected = state.members.filter((m) => m.status === "active" && m.connectionId !== null);
    const nonHostActive = activeConnected.filter((m) => m.deviceId !== state.hostDeviceId);
    const pendingAdmissions = state.members.filter((m) => m.status === "pending" && m.admissionId !== null);
    const replaying = state.members.filter((m) => m.status === "pending" && m.resumePhase === "replaying-backlog");
    const disconnectedActive = state.members.filter(
      (m) => m.status === "disconnected" && m.resumeStatus === "active" && !m.requiresFreshAdmission,
    );
    const membersWithBacklog = state.members.filter((m) => m.connectionId !== null && m.backlog.length > 0 && m.resumePhase === null);

    // Build weighted candidate actions based on live room state + adversarial probes.
    const actions: Array<() => Promise<void>> = [];

    // 1. Drain backlogs with valid prefix ACK (sometimes partial prefix, sometimes full).
    if (membersWithBacklog.length > 0) {
      actions.push(async () => {
        const m = pick(membersWithBacklog);
        const idx = rng() < 0.7 ? m.backlog.length - 1 : Math.floor(rng() * m.backlog.length);
        const targetId = entryId(m.backlog[idx]);
        await applyTransition("delivery-ack", () =>
          reduceSecureRelayV4(
            state,
            actorFor(m.deviceId),
            { kind: "delivery-ack", v: 4, suite: 32, roomInstance, requestId: ids(), lastMessageId: targetId },
            { now, nextGrantTokenId: ids() },
          ),
        );
      });
    }

    // 2. Complete pending admissions step-by-step (join -> Add commit -> welcome -> bootstrap -> join-proof -> activate).
    if (pendingAdmissions.length === 0 && state.members.filter((m) => m.status !== "retired").length < 5 && hostMember?.status === "active" && hostMember.connectionId) {
      actions.push(async () => {
        const joiner = await makeDevice(ids, deviceSeq++);
        const reqId = ids();
        const res = await applyTransition("join", async () =>
          reduceSecureRelayV4(
            state,
            { deviceId: joiner.deviceId, connectionId: joiner.connectionId, authentication: "invitation" },
            {
              kind: "join",
              requestId: reqId,
              ...(hostMember.joinedOrder > 1 && { expectedHostId: hostMember.deviceId }),
              signaturePublicKey: joiner.publicKey,
              hello: { v: 4, suite: 32, roomInstance, deviceId: joiner.deviceId, keyPackage: joiner.keyPackage },
              memberBinding: await makeBinding("admission", roomInstance, joiner, reqId, ids),
            },
            { now, nextGrantTokenId: ids() },
          ),
        );
        if (res.ok) {
          devices.set(joiner.deviceId, joiner);
          admittedKeyPackages.push(joiner.keyPackage);
        }
      });
    }

    // Adversarial: attempt to join with an already-admitted KeyPackage (must always reject).
    if (admittedKeyPackages.length >= 1 && rng() < 0.15) {
      actions.push(async () => {
        const reusedKeyPackage = pick(admittedKeyPackages);
        const spoof = await makeDevice(ids, deviceSeq++);
        spoof.keyPackage = reusedKeyPackage;
        const reqId = ids();
        await applyTransition(
          "adv-keypackage-reuse",
          async () =>
            reduceSecureRelayV4(
              state,
              { deviceId: spoof.deviceId, connectionId: spoof.connectionId, authentication: "invitation" },
              {
                kind: "join",
                requestId: reqId,
                ...(hostMember && hostMember.joinedOrder > 1 && { expectedHostId: hostMember.deviceId }),
                signaturePublicKey: spoof.publicKey,
                hello: { v: 4, suite: 32, roomInstance, deviceId: spoof.deviceId, keyPackage: spoof.keyPackage },
                memberBinding: await makeBinding("admission", roomInstance, spoof, reqId, ids),
              },
              { now, nextGrantTokenId: ids() },
            ),
          { expectReject: true },
        );
      });
    }

    for (const p of pendingAdmissions) {
      if (p.pendingPhase === "awaiting-welcome" && p.admissionCommitMessageId === null && hostMember?.status === "active" && hostMember.connectionId && hostMember.backlog.length === 0) {
        if (state.currentGrant?.deviceId === hostMember.deviceId && state.pendingZombieRemovals.length === 0) {
          actions.push(async () => {
            const g = state.currentGrant!;
            const frame: SecureClientFrameV4 = {
              kind: "relay",
              relayKind: "commit",
              admissionId: p.admissionId!,
              grant: wireGrant(g),
              envelope: envelope(roomInstance, ids(), "group", ids(24)),
            };
            const res = await applyTransition("admission-add-commit", () =>
              reduceSecureRelayV4(state, actorFor(hostMember.deviceId), frame, { now, nextGrantTokenId: ids() }),
            );
            if (res.ok && res.state.recentMessages.some((r) => r.id === frame.envelope.messageId)) {
              devices.get(hostMember.deviceId)!.lastSentFrame = frame;
            }
          });
        } else if (!state.currentGrant) {
          actions.push(async () => {
            await applyTransition("host-order-for-add", () =>
              reduceSecureRelayV4(
                state,
                actorFor(hostMember.deviceId),
                { kind: "order-request", v: 4, suite: 32, roomInstance, requestId: ids() },
                { now, nextGrantTokenId: ids() },
              ),
            );
          });
        }
      } else if (p.pendingPhase === "awaiting-welcome" && p.admissionCommitMessageId !== null && hostMember?.status === "active" && hostMember.connectionId && hostMember.backlog.length === 0) {
        actions.push(async () => {
          const frame: SecureClientFrameV4 = {
            kind: "relay",
            relayKind: "welcome",
            admissionId: p.admissionId!,
            commitMessageId: p.admissionCommitMessageId!,
            envelope: envelope(roomInstance, ids(), "device", ids(24), p.deviceId),
          };
          await applyTransition("admission-welcome", () =>
            reduceSecureRelayV4(state, actorFor(hostMember.deviceId), frame, { now, nextGrantTokenId: ids() }),
          );
        });
      } else if (p.pendingPhase === "awaiting-bootstrap" && p.welcomeMessageId !== null && hostMember?.status === "active" && hostMember.connectionId && hostMember.backlog.length === 0) {
        if (state.currentGrant?.deviceId === hostMember.deviceId) {
          actions.push(async () => {
            const g = state.currentGrant!;
            const frame: SecureClientFrameV4 = {
              kind: "relay",
              relayKind: "bootstrap",
              admissionId: p.admissionId!,
              welcomeMessageId: p.welcomeMessageId!,
              grant: wireGrant(g),
              envelope: envelope(roomInstance, ids(), "group", ids(24)),
            };
            await applyTransition("admission-bootstrap", () =>
              reduceSecureRelayV4(state, actorFor(hostMember.deviceId), frame, { now, nextGrantTokenId: ids() }),
            );
          });
        } else {
          actions.push(async () => {
            await applyTransition("host-order-for-bootstrap", () =>
              reduceSecureRelayV4(
                state,
                actorFor(hostMember.deviceId),
                { kind: "order-request", v: 4, suite: 32, roomInstance, requestId: ids() },
                { now, nextGrantTokenId: ids() },
              ),
            );
          });
        }
      } else if (p.pendingPhase === "awaiting-proof" && p.proofMessageId === null && p.proofGrant && p.connectionId && p.backlog.length === 0) {
        actions.push(async () => {
          const frame: SecureClientFrameV4 = {
            kind: "relay",
            relayKind: "join-proof",
            admissionId: p.admissionId!,
            welcomeMessageId: p.welcomeMessageId!,
            grant: wireGrant(p.proofGrant!),
            envelope: envelope(roomInstance, ids(), "group", ids(24)),
          };
          await applyTransition("admission-join-proof", () =>
            reduceSecureRelayV4(state, actorFor(p.deviceId), frame, { now, nextGrantTokenId: ids() }),
          );
        });
      } else if (p.pendingPhase === "awaiting-proof" && p.proofMessageId !== null && hostMember?.status === "active" && hostMember.connectionId && hostMember.backlog.length === 0) {
        actions.push(async () => {
          const res = await applyTransition("admission-activate", () =>
            reduceSecureRelayV4(
              state,
              actorFor(hostMember.deviceId),
              {
                kind: "activate",
                v: 4,
                suite: 32,
                roomInstance,
                requestId: ids(),
                deviceId: p.deviceId,
                admissionId: p.admissionId!,
                proofMessageId: p.proofMessageId!,
                signaturePublicKey: p.signaturePublicKey!,
              },
              { now, nextGrantTokenId: ids() },
            ),
          );
          if (res.ok) stats.admissionsCompleted++;
        });
      }

      // Occasionally cancel a mid-flight admission (exercises post-Add zombie removal barrier).
      if (hostMember?.status === "active" && hostMember.connectionId && rng() < 0.08) {
        actions.push(async () => {
          await applyTransition("cancel-admission", () =>
            reduceSecureRelayV4(
              state,
              actorFor(hostMember.deviceId),
              {
                kind: "cancel-admission",
                v: 4,
                suite: 32,
                roomInstance,
                requestId: ids(),
                deviceId: p.deviceId,
                admissionId: p.admissionId!,
              },
              { now, nextGrantTokenId: ids() },
            ),
          );
        });
      }
    }

    // 3. Complete zombie removals (commit + retire-member).
    const zombie = state.pendingZombieRemovals[0];
    if (zombie && hostMember?.status === "active" && hostMember.connectionId && hostMember.backlog.length === 0) {
      if (zombie.removalCommitMessageId === null) {
        if (state.currentGrant?.deviceId === hostMember.deviceId) {
          actions.push(async () => {
            const g = state.currentGrant!;
            const frame: SecureClientFrameV4 = {
              kind: "relay",
              relayKind: "commit",
              grant: wireGrant(g),
              retirementDeviceId: zombie.deviceId,
              retirementAdmissionCommitMessageId: zombie.admissionCommitMessageId,
              envelope: envelope(roomInstance, ids(), "group", ids(24)),
            };
            await applyTransition("zombie-remove-commit", () =>
              reduceSecureRelayV4(state, actorFor(hostMember.deviceId), frame, { now, nextGrantTokenId: ids() }),
            );
          });
        } else if (!state.currentGrant) {
          actions.push(async () => {
            await applyTransition("host-order-for-zombie", () =>
              reduceSecureRelayV4(
                state,
                actorFor(hostMember.deviceId),
                { kind: "order-request", v: 4, suite: 32, roomInstance, requestId: ids() },
                { now, nextGrantTokenId: ids() },
              ),
            );
          });
        }
      } else {
        actions.push(async () => {
          const res = await applyTransition("retire-member", () =>
            reduceSecureRelayV4(
              state,
              actorFor(hostMember.deviceId),
              {
                kind: "retire-member",
                v: 4,
                suite: 32,
                roomInstance,
                requestId: ids(),
                deviceId: zombie.deviceId,
                commitMessageId: zombie.removalCommitMessageId!,
              },
              { now, nextGrantTokenId: ids() },
            ),
          );
          if (res.ok) stats.zombieRemovalsCompleted++;
        });
      }
    }

    // 4. Resolve pending host previews (application-decision / commit-decision).
    if (state.pendingApplication && hostMember?.status === "active" && hostMember.connectionId && hostMember.backlog.length === 0) {
      actions.push(async () => {
        const pending = state.pendingApplication!;
        const approve = rng() < 0.75;
        const isManualTransfer = pending.frame.relayKind === "host-transfer-accept";
        await applyTransition(
          approve ? "application-approve" : "application-reject",
          () =>
            reduceSecureRelayV4(
              state,
              actorFor(hostMember.deviceId),
              {
                kind: "application-decision",
                v: 4,
                suite: 32,
                roomInstance,
                requestId: ids(),
                messageId: pending.frame.envelope.messageId,
                decision: approve ? "approve" : "reject",
              },
              { now, nextGrantTokenId: ids() },
            ),
          { recordConsentFor: approve && isManualTransfer ? pending.fromDeviceId : undefined },
        );
      });
    }

    if (state.pendingCommit && hostMember?.status === "active" && hostMember.connectionId && hostMember.backlog.length === 0) {
      actions.push(async () => {
        const pending = state.pendingCommit!;
        const approve = rng() < 0.7;
        await applyTransition(approve ? "commit-approve" : "commit-reject", () =>
          reduceSecureRelayV4(
            state,
            actorFor(hostMember.deviceId),
            {
              kind: "commit-decision",
              v: 4,
              suite: 32,
              roomInstance,
              requestId: ids(),
              messageId: pending.frame.envelope.messageId,
              decision: approve ? "approve" : "reject",
            },
            { now, nextGrantTokenId: ids() },
          ),
        );
      });
    }

    // 5. Order requests from active connected members (and prioritize a pending succession candidate).
    if (state.pendingHostTransfer && !state.currentGrant) {
      const target = state.members.find((m) => m.deviceId === state.pendingHostTransfer!.targetDeviceId);
      if (target && target.status === "active" && target.connectionId && target.backlog.length === 0) {
        const reqTargetOrder = async () => {
          await applyTransition("candidate-order-request", () =>
            reduceSecureRelayV4(
              state,
              actorFor(target.deviceId),
              { kind: "order-request", v: 4, suite: 32, roomInstance, requestId: ids() },
              { now, nextGrantTokenId: ids() },
            ),
          );
        };
        actions.push(reqTargetOrder, reqTargetOrder);
      }
    }
    if (activeConnected.length > 0 && state.orderQueue.length < 3) {
      actions.push(async () => {
        const requester = pick(activeConnected);
        await applyTransition("order-request", () =>
          reduceSecureRelayV4(
            state,
            actorFor(requester.deviceId),
            { kind: "order-request", v: 4, suite: 32, roomInstance, requestId: ids() },
            { now, nextGrantTokenId: ids() },
          ),
        );
      });
    }

    // 6. Use current grant: ordinary application, succession policy, succession accept/reject, manual transfer, or commit.
    if (state.currentGrant) {
      const g = state.currentGrant;
      const holder = state.members.find((m) => m.deviceId === g.deviceId);
      const holderRec = devices.get(g.deviceId);
      if (holder && holderRec && holder.status === "active" && holder.connectionId === g.connectionId && holder.backlog.length === 0) {
        const isHost = g.deviceId === state.hostDeviceId;
        const transfer = state.pendingHostTransfer;

        // Preauthorized automatic host succession response (real ML-DSA-44 signature).
        if (transfer?.policyEventId && transfer.targetDeviceId === g.deviceId && now < transfer.expiresAt) {
          const respondToSuccession = async () => {
            const action: "accept" | "reject" = rng() < 0.7 ? "accept" : "reject";
            const signed = await signSecureApplicationEventV4(
              {
                v: 4,
                roomInstance,
                eventId: ids(),
                deviceId: holderRec.deviceId,
                deviceSequence: holderRec.seq++,
                logicalOrder: g.logicalOrder,
                content: {
                  type: "host-succession",
                  action,
                  policyEventId: transfer.policyEventId!,
                  authorizationId: transfer.authorizationId,
                },
              },
              async (bytes) => mlDsa44SignWithSeed(bytes, holderRec.secretKey),
            );
            const frame: SecureClientFrameV4 = {
              kind: "relay",
              relayKind: "host-transfer-accept",
              authorizationId: transfer.authorizationId,
              grant: wireGrant(g),
              envelope: envelope(roomInstance, ids(), "group", ids(24)),
              authorityEvent: signed,
            };
            const res = await applyTransition(
              `succession-${action}`,
              () => reduceSecureRelayV4(state, actorFor(holderRec.deviceId), frame, { now, nextGrantTokenId: ids() }),
              { recordConsentFor: action === "accept" ? holderRec.deviceId : undefined },
            );
            if (res.ok && res.state.recentMessages.some((r) => r.id === frame.envelope.messageId)) {
              holderRec.lastSentFrame = frame;
            }
          };
          actions.push(respondToSuccession, respondToSuccession);

          // Adversarial: forged signature or wrong policyEventId on succession response (must reject).
          if (rng() < 0.35) {
            actions.push(async () => {
              const wrongPolicy = rng() < 0.5;
              const signed = await signSecureApplicationEventV4(
                {
                  v: 4,
                  roomInstance,
                  eventId: ids(),
                  deviceId: holderRec.deviceId,
                  deviceSequence: holderRec.seq++,
                  logicalOrder: g.logicalOrder,
                  content: {
                    type: "host-succession",
                    action: "accept",
                    policyEventId: wrongPolicy ? ids() : transfer.policyEventId!,
                    authorizationId: transfer.authorizationId,
                  },
                },
                async (bytes) => mlDsa44SignWithSeed(bytes, holderRec.secretKey),
              );
              const badEvent = wrongPolicy ? signed : { ...signed, signature: ids(ML_DSA_44_SIGNATURE_BYTES) };
              await applyTransition(
                wrongPolicy ? "adv-wrong-policy-id" : "adv-forged-succession-sig",
                () =>
                  reduceSecureRelayV4(
                    state,
                    actorFor(holderRec.deviceId),
                    {
                      kind: "relay",
                      relayKind: "host-transfer-accept",
                      authorizationId: transfer.authorizationId,
                      grant: wireGrant(g),
                      envelope: envelope(roomInstance, ids(), "group", ids(24)),
                      authorityEvent: badEvent,
                    },
                    { now, nextGrantTokenId: ids() },
                  ),
                { expectReject: true },
              );
            });
          }

          // Adversarial: wrong candidate tries to accept this offer (must reject).
          const imposter = nonHostActive.find((m) => m.deviceId !== transfer.targetDeviceId);
          if (imposter && rng() < 0.4) {
            actions.push(async () => {
              const impRec = devices.get(imposter.deviceId)!;
              const signed = await signSecureApplicationEventV4(
                {
                  v: 4,
                  roomInstance,
                  eventId: ids(),
                  deviceId: impRec.deviceId,
                  deviceSequence: impRec.seq++,
                  logicalOrder: g.logicalOrder,
                  content: {
                    type: "host-succession",
                    action: "accept",
                    policyEventId: transfer.policyEventId!,
                    authorizationId: transfer.authorizationId,
                  },
                },
                async (bytes) => mlDsa44SignWithSeed(bytes, impRec.secretKey),
              );
              await applyTransition(
                "adv-wrong-succession-target",
                () =>
                  reduceSecureRelayV4(
                    state,
                    actorFor(impRec.deviceId),
                    {
                      kind: "relay",
                      relayKind: "host-transfer-accept",
                      authorizationId: transfer.authorizationId,
                      grant: wireGrant(g),
                      envelope: envelope(roomInstance, ids(), "group", ids(24)),
                      authorityEvent: signed,
                    },
                    { now, nextGrantTokenId: ids() },
                  ),
                { expectReject: true },
              );
            });
          }
        } else if (transfer && !transfer.policyEventId && transfer.targetDeviceId === g.deviceId && now < transfer.expiresAt) {
          // Manual host-transfer acceptance.
          actions.push(async () => {
            const frame: SecureClientFrameV4 = {
              kind: "relay",
              relayKind: "host-transfer-accept",
              authorizationId: transfer.authorizationId,
              grant: wireGrant(g),
              envelope: envelope(roomInstance, ids(), "group", ids(24)),
            };
            const res = await applyTransition("manual-transfer-accept", () =>
              reduceSecureRelayV4(state, actorFor(holderRec.deviceId), frame, { now, nextGrantTokenId: ids() }),
            );
            if (res.ok && res.state.recentMessages.some((r) => r.id === frame.envelope.messageId)) {
              holderRec.lastSentFrame = frame;
            }
          });
        } else {
          // Host publishes signed host-succession-policy when missing or outdated.
          if (isHost && nonHostActive.length > 0 && state.pendingZombieRemovals.length === 0 && (!state.hostSuccession || rng() < 0.25)) {
            actions.push(async () => {
              const eligibleIds = state.members
                .filter((m) => m.deviceId !== holderRec.deviceId && (m.status === "active" || m.resumeStatus === "active"))
                .sort((a, b) => a.joinedOrder - b.joinedOrder)
                .map((m) => m.deviceId);
              if (eligibleIds.length === 0) return;
              const signed = await signSecureApplicationEventV4(
                {
                  v: 4,
                  roomInstance,
                  eventId: ids(),
                  deviceId: holderRec.deviceId,
                  deviceSequence: holderRec.seq++,
                  logicalOrder: g.logicalOrder,
                  content: { type: "host-succession-policy", deviceIds: eligibleIds },
                },
                async (bytes) => mlDsa44SignWithSeed(bytes, holderRec.secretKey),
              );
              const frame: SecureClientFrameV4 = {
                kind: "relay",
                relayKind: "application",
                grant: wireGrant(g),
                envelope: envelope(roomInstance, ids(), "group", ids(24)),
                authorityEvent: signed,
              };
              const res = await applyTransition("publish-succession-policy", () =>
                reduceSecureRelayV4(state, actorFor(holderRec.deviceId), frame, { now, nextGrantTokenId: ids() }),
              );
              if (res.ok && res.state.recentMessages.some((r) => r.id === frame.envelope.messageId)) {
                holderRec.lastSentFrame = frame;
              }
            });
          }

          // Ordinary application frame (and occasionally remember message ID as a manual transfer offer).
          actions.push(async () => {
            const msgId = ids();
            const frame: SecureClientFrameV4 = {
              kind: "relay",
              relayKind: "application",
              grant: wireGrant(g),
              envelope: envelope(roomInstance, msgId, "group", ids(24)),
            };
            const res = await applyTransition("application", () =>
              reduceSecureRelayV4(state, actorFor(holderRec.deviceId), frame, { now, nextGrantTokenId: ids() }),
            );
            if (res.ok && res.state.recentMessages.some((r) => r.id === frame.envelope.messageId)) {
              holderRec.lastSentFrame = frame;
            }
            if (res.ok && isHost && nonHostActive.length > 0 && rng() < 0.2) {
              lastManualOfferMsgId = msgId;
              lastManualOfferTarget = pick(nonHostActive).deviceId;
            }
          });

          // Ordinary self-update commit.
          if (state.pendingZombieRemovals.length === 0 && rng() < 0.2) {
            actions.push(async () => {
              const frame: SecureClientFrameV4 = {
                kind: "relay",
                relayKind: "commit",
                grant: wireGrant(g),
                envelope: envelope(roomInstance, ids(), "group", ids(24)),
              };
              const res = await applyTransition("self-update-commit", () =>
                reduceSecureRelayV4(state, actorFor(holderRec.deviceId), frame, { now, nextGrantTokenId: ids() }),
              );
              if (res.ok && res.state.recentMessages.some((r) => r.id === frame.envelope.messageId)) {
                holderRec.lastSentFrame = frame;
              }
            });
          }

          // Adversarial: submit frame using a stale connection ID (must reject).
          if (holderRec.staleConnectionIds.length > 0 && rng() < 0.2) {
            actions.push(async () => {
              const staleConn = pick(holderRec.staleConnectionIds);
              await applyTransition(
                "adv-stale-grant-socket",
                () =>
                  reduceSecureRelayV4(
                    state,
                    actorFor(holderRec.deviceId, staleConn),
                    {
                      kind: "relay",
                      relayKind: "application",
                      grant: wireGrant(g),
                      envelope: envelope(roomInstance, ids(), "group", ids(24)),
                    },
                    { now, nextGrantTokenId: ids() },
                  ),
                { expectReject: true },
              );
            });
          }
        }
      }
    }

    // 7. Manual authorize-host-transfer.
    if (
      lastManualOfferMsgId &&
      lastManualOfferTarget &&
      hostMember?.status === "active" &&
      hostMember.connectionId &&
      hostMember.backlog.length === 0 &&
      !state.pendingHostTransfer &&
      state.pendingZombieRemovals.length === 0 &&
      rng() < 0.25
    ) {
      actions.push(async () => {
        const offerId = lastManualOfferMsgId!;
        const targetId = lastManualOfferTarget!;
        lastManualOfferMsgId = null;
        await applyTransition("authorize-host-transfer", () =>
          reduceSecureRelayV4(
            state,
            actorFor(hostMember.deviceId),
            {
              kind: "authorize-host-transfer",
              v: 4,
              suite: 32,
              roomInstance,
              requestId: ids(),
              deviceId: targetId,
              offerMessageId: offerId,
            },
            { now, nextGrantTokenId: ids() },
          ),
        );
      });
    }

    // 8. Retry an exact previously sent relay frame (idempotent) + adversarial tampered retry (must reject).
    const retryable = activeConnected.filter((m) => devices.get(m.deviceId)?.lastSentFrame !== null);
    if (retryable.length > 0 && rng() < 0.12) {
      actions.push(async () => {
        const m = pick(retryable);
        const rec = devices.get(m.deviceId)!;
        const orig = rec.lastSentFrame!;
        if (rng() < 0.5) {
          await applyTransition("exact-retry", () =>
            reduceSecureRelayV4(state, actorFor(m.deviceId), orig, { now, nextGrantTokenId: ids() }),
          );
        } else if (orig.kind === "relay" && state.recentMessages.some((r) => r.id === orig.envelope.messageId)) {
          const tampered: SecureClientFrameV4 = {
            ...orig,
            envelope: { ...orig.envelope, payload: ids(24) },
          };
          await applyTransition(
            "adv-tampered-retry",
            () => reduceSecureRelayV4(state, actorFor(m.deviceId), tampered, { now, nextGrantTokenId: ids() }),
            { expectReject: true },
          );
        }
      });
    }

    // 9. Disconnects (guest or host — triggers immediate succession offer when policy exists!).
    if (activeConnected.length > 1 && rng() < 0.18) {
      actions.push(async () => {
        // Favor disconnecting guests slightly, but also disconnect host to test succession!
        const target = rng() < 0.3 && hostMember?.connectionId ? hostMember : pick(nonHostActive);
        const rec = devices.get(target.deviceId)!;
        if (target.connectionId) rec.staleConnectionIds.push(target.connectionId);
        await applyTransition(target.deviceId === state.hostDeviceId ? "host-disconnect" : "guest-disconnect", () =>
          disconnectSecureRelayDeviceV4(state, actorFor(target.deviceId), { now, nextGrantTokenId: ids() }),
        );
      });
    }

    // 10. Resume disconnected active members (including mid-replay replacement!).
    if (disconnectedActive.length > 0) {
      actions.push(async () => {
        const m = pick(disconnectedActive);
        const rec = devices.get(m.deviceId)!;
        const freshConn = ids();
        rec.staleConnectionIds.push(rec.connectionId);
        rec.connectionId = freshConn;
        const reqId = ids();
        const res = await applyTransition("resume", () =>
          reduceSecureRelayV4(
            state,
            { deviceId: m.deviceId, connectionId: freshConn, authentication: "device" },
            { kind: "resume", v: 4, suite: 32, roomInstance, requestId: reqId, deviceId: m.deviceId },
            { now, nextGrantTokenId: ids() },
          ),
        );
        if (res.ok) {
          const updated = res.state.members.find((c) => c.deviceId === m.deviceId)!;
          rec.capturedReplayEnd = updated.backlog.length === 0
            ? updated.resumeRequestId
            : entryId(updated.backlog[updated.backlog.length - 1]);
        }
      });
    }

    // Complete replay or test stale-terminator / mid-replay replacement.
    if (replaying.length > 0) {
      actions.push(async () => {
        const m = pick(replaying);
        const rec = devices.get(m.deviceId)!;
        const currentEnd = m.backlog.length === 0 ? m.resumeRequestId! : entryId(m.backlog[m.backlog.length - 1]);
        if (rec.capturedReplayEnd && rec.capturedReplayEnd !== currentEnd && rng() < 0.5) {
          // Adversarial: submit the stale captured terminator after backlog grew (e.g. succession happened during replay!).
          await applyTransition(
            "adv-stale-resume-terminator",
            () =>
              reduceSecureRelayV4(
                state,
                actorFor(m.deviceId),
                {
                  kind: "resume-complete",
                  v: 4,
                  suite: 32,
                  roomInstance,
                  requestId: ids(),
                  lastMessageId: rec.capturedReplayEnd!,
                },
                { now, nextGrantTokenId: ids() },
              ),
            { expectReject: true },
          );
        } else if (rng() < 0.15) {
          // Interrupt replay with a replacement socket!
          const freshConn = ids();
          if (m.connectionId) rec.staleConnectionIds.push(m.connectionId);
          rec.connectionId = freshConn;
          await applyTransition("mid-replay-replace", () =>
            reduceSecureRelayV4(
              state,
              { deviceId: m.deviceId, connectionId: freshConn, authentication: "device" },
              { kind: "resume", v: 4, suite: 32, roomInstance, requestId: ids(), deviceId: m.deviceId },
              { now, nextGrantTokenId: ids() },
            ),
          );
        } else {
          const res = await applyTransition("resume-complete", () =>
            reduceSecureRelayV4(
              state,
              actorFor(m.deviceId),
              {
                kind: "resume-complete",
                v: 4,
                suite: 32,
                roomInstance,
                requestId: ids(),
                lastMessageId: currentEnd,
              },
              { now, nextGrantTokenId: ids() },
            ),
          );
          if (res.ok) {
            rec.capturedReplayEnd = null;
            stats.resumesCompleted++;
          }
        }
      });
    }

    // Adversarial: join with wrong expectedHostId after host succession (must reject).
    if (hostMember && hostMember.joinedOrder > 1 && pendingAdmissions.length === 0 && rng() < 0.25) {
      actions.push(async () => {
        const spoof = await makeDevice(ids, deviceSeq++);
        const reqId = ids();
        await applyTransition(
          "adv-wrong-expected-host",
          async () =>
            reduceSecureRelayV4(
              state,
              { deviceId: spoof.deviceId, connectionId: spoof.connectionId, authentication: "invitation" },
              {
                kind: "join",
                requestId: reqId,
                expectedHostId: founder.deviceId,
                signaturePublicKey: spoof.publicKey,
                hello: { v: 4, suite: 32, roomInstance, deviceId: spoof.deviceId, keyPackage: spoof.keyPackage },
                memberBinding: await makeBinding("admission", roomInstance, spoof, reqId, ids),
              },
              { now, nextGrantTokenId: ids() },
            ),
          { expectReject: true },
        );
      });
    }

    // Adversarial: non-host attempts host-only activate or retire-member (must reject).
    if (nonHostActive.length > 0 && pendingAdmissions.length > 0 && rng() < 0.2) {
      actions.push(async () => {
        const nonHost = pick(nonHostActive);
        const p = pick(pendingAdmissions);
        await applyTransition(
          "adv-non-host-activate",
          () =>
            reduceSecureRelayV4(
              state,
              actorFor(nonHost.deviceId),
              {
                kind: "activate",
                v: 4,
                suite: 32,
                roomInstance,
                requestId: ids(),
                deviceId: p.deviceId,
                admissionId: p.admissionId!,
                proofMessageId: p.proofMessageId ?? ids(),
                signaturePublicKey: p.signaturePublicKey!,
              },
              { now, nextGrantTokenId: ids() },
            ),
          { expectReject: true },
        );
      });
    }

    // Adversarial: pending joiner attempts device resume (must reject).
    if (pendingAdmissions.length > 0 && rng() < 0.2) {
      actions.push(async () => {
        const p = pick(pendingAdmissions);
        await applyTransition(
          "adv-pending-resume",
          () =>
            reduceSecureRelayV4(
              state,
              { deviceId: p.deviceId, connectionId: ids(), authentication: "device" },
              { kind: "resume", v: 4, suite: 32, roomInstance, requestId: ids(), deviceId: p.deviceId },
              { now, nextGrantTokenId: ids() },
            ),
          { expectReject: true },
        );
      });
    }

    // 11. Adversarial: retired/fenced member attempts resume (must reject).
    const retiredMembers = state.members.filter((m) => m.status === "retired" || m.requiresFreshAdmission);
    if (retiredMembers.length > 0 && rng() < 0.15) {
      actions.push(async () => {
        const m = pick(retiredMembers);
        await applyTransition(
          "adv-retired-resume",
          () =>
            reduceSecureRelayV4(
              state,
              { deviceId: m.deviceId, connectionId: ids(), authentication: "device" },
              { kind: "resume", v: 4, suite: 32, roomInstance, requestId: ids(), deviceId: m.deviceId },
              { now, nextGrantTokenId: ids() },
            ),
          { expectReject: true },
        );
      });
    }

    // 12. Clock jump + alarm advance (exercises offer expiry, grant expiry, admission expiry, disconnect grace expiry).
    if (rng() < 0.14) {
      actions.push(async () => {
        const jump = pick([1_000, 16_000, 31_000, SECURE_ACTIVE_DISCONNECT_GRACE_MS_V4 + 1_000, SECURE_ADMISSION_TTL_MS_V4 + 1_000]);
        now += jump;
        await applyTransition(`alarm+${jump}ms`, () =>
          advanceSecureRelayV4(state, { now, nextGrantTokenId: ids() }),
        );
      });
    }

    if (actions.length === 0) {
      now += 31_000;
      await applyTransition("alarm-unstick", () =>
        advanceSecureRelayV4(state, { now, nextGrantTokenId: ids() }),
      );
      continue;
    }

    await pick(actions)();
  }

  return stats;
}

describe("stateful randomized relay conformance fuzzer", () => {
  it("preserves all relay-conformance and cross-step protocol invariants across 20 seeded adversarial rooms", async () => {
    const totals = {
      accepted: 0,
      rejected: 0,
      adversarialRejected: 0,
      hostSwitches: 0,
      admissionsCompleted: 0,
      resumesCompleted: 0,
      zombieRemovalsCompleted: 0,
      roomsRetired: 0,
    };

    for (let seed = 1; seed <= 20; seed++) {
      const s = await runSeededFuzz(seed, 300);
      totals.accepted += s.accepted;
      totals.rejected += s.rejected;
      totals.adversarialRejected += s.adversarialRejected;
      totals.hostSwitches += s.hostSwitches;
      totals.admissionsCompleted += s.admissionsCompleted;
      totals.resumesCompleted += s.resumesCompleted;
      totals.zombieRemovalsCompleted += s.zombieRemovalsCompleted;
      if (s.roomRetired) totals.roomsRetired++;
    }

    expect(totals.accepted).toBeGreaterThan(2_000);
    expect(totals.adversarialRejected).toBeGreaterThan(100);
    expect(totals.admissionsCompleted).toBeGreaterThan(25);
    expect(totals.resumesCompleted).toBeGreaterThan(15);
    expect(totals.hostSwitches).toBeGreaterThan(8);
    expect(totals.zombieRemovalsCompleted).toBeGreaterThan(8);
  }, 60_000);
});

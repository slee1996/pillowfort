# Pillowfort: Safety of the Room State Machines

*Induction and finite exploration · Protocol v4-CS1 (Post-Quantum Suite 0x0020) · Evidence edition 17 · 23 December 2026*

For each of the four core model machines, three focused coupling models, and their product composition (eight TLAPS modules totaling 809 obligations under TLAPM `342a744` and native Z3 4.13.3 with fresh fingerprints), we prove that the initial state satisfies an invariant and that each permitted step preserves it. A product step either takes the corresponding component step or leaves that component unchanged. Along with the product’s own send interlock, this establishes **safety at every step**, not a promise that any particular step will occur. [Proof record](https://github.com/slee1996/pillowfort/blob/main/paper/evidence/qualification-r17/induction.json).

| Machine | Obligations | What the induction preserves |
|:--|--:|:--|
| M1: delivery | 87 | A send follows storage; grants belong to the current connection; prefix acknowledgment follows application. |
| M2: admission | 54 | Activation follows approval, a stored Add, Welcome and proof; a reserved key token is not reused; durable `ambiguous` stays set through unactivated post-request phases and clears on activation or retirement. |
| M3: resume | 45 | Reconciled replay precedes completion; the replacement connection cannot become ready without its matching acknowledgment. |
| M4: succession | 253 | An offer fences rather than promotes. A switch consumes the nominated member’s stored acceptance, discards the old policy and initiates removal. |
| RepeatedResume | 54 | Old completion requests and delayed ACKs retained across arbitrary replacement sockets cannot release a newer incarnation. |
| ResumeAcrossSuccession | 188 | Coupled M3 replay + M4 handoff: a returning guest activates only under an authenticated replayed host view and exact non-superseded backlog terminator. |
| ReconnectRace | 48 | Host/guest recovery serialization, fencing of replaced sockets, late-close isolation, and persisted offer-deadline consistency across restarts. |
| Composition | 80 | Every product transition projects to a permitted action or stutter in each component; ordinary sends obey the enabled interlocks. |

The induction quantifies over all trace lengths, natural operation and backlog bounds, and arbitrary positive finite bounds on admission ranks and socket incarnations. New ranks are never recycled. On each live change of authority the combined model requires a stored acceptance from the nominee. The selected rank is the least eligible and each offer removes one rank from the current policy’s untried set. Finite depletion bounds the number of offers under that policy; it does not require a participant to answer or prove a deadline will fire.

`RepeatedResume`, `ResumeAcrossSuccession`, and `ReconnectRace` prove unbounded inductive safety for repeated socket incarnations, cross-host replay boundary reconciliation, and host/guest recovery races. [Concrete decision checks](https://github.com/slee1996/pillowfort/blob/main/paper/evidence/qualification-r17/guards.json) (28 scalar guard equivalences, 56 non-vacuity witnesses, and the ordered first-eligible scan) and [publication-path checks](https://github.com/slee1996/pillowfort/blob/main/paper/evidence/qualification-r17/boundaries.json) (36 storage-before-effect obligations across `src/room.ts`, `src/participant/secureRoomController.ts`, `src/participant/secureRoomEngine.ts`, and `src/participant/cryptoStateStore.ts`, rejecting 10 in-memory negative controls) connect selected source expressions and storage boundaries to these claims, reproducing byte-for-byte identically on macOS arm64 and GitHub Actions Ubuntu x86_64. Neither result establishes agreement between arbitrary divergent MLS histories.

## Finite exploration and reachable failure schedules

| Configuration | Generated states | Distinct states |
|---|---:|---:|
| M1 delivery | 1,186 | 338 |
| M2 admission | 251 | 122 |
| Re-offer and re-invitation | 24 | 19 |
| M3 resume | 24 | 16 |
| M4 succession | 507 | 201 |
| Changing membership, four ranks | 10,386 | 2,929 |
| Guest resume during handoff | 524 | 214 |
| Two guest replacement sockets after handoff | 42 | 38 |
| Four replacements, earlier receipts retained | 394 | 336 |
| Racing resumes and replay of an undelivered offer | 601 | 370 |
| Watched host, two socket incarnations | 157 | 96 |
| Idle retirement, two original connections and one restart | 7,597 | 2,014 |
| Composed M1, 12 steps | 15,297 | 670 |
| Composed M1+M2, 12 steps | 36,889 | 3,772 |
| Composed M1+M2+M3, 12 steps | 37,869 | 18,191 |
| Composed M1–M4, 12 steps | 991,138 | 350,246 |
| Composed M1–M4, backlog 2, 16 steps | 6,987,480 | 2,223,390 |
| Outcome, rejection and atomic restoration | 601 | 205 |
| Historical markers, close and two retirements | 2,445 | 736 |
| Full finite M1–M4 product, no depth cutoff | 27,343,801 | 6,544,512 |

These finite configurations use at most two operation/KeyPackage tokens and backlog capacity two. The two new component profiles explore four admission ranks and five socket incarnations respectively. Time appears as relevant deadline regions. The full finite composition explores all reachable states for one operation, one KeyPackage token and one backlog slot, with no limit on path length; larger domains still use the stated cutoffs. Counts are per configuration; they must not be interpreted as disjoint implementation states.

The seven original sensitivity checks cover persistence ordering, grant and transfer binding, host preview readiness, KeyPackage reuse, snapshot reconciliation and admission interlocks; edition 16 adds `DropAmbiguous` on `M2Admission` (clearing durable `s.ambiguous` on crash while pending, detected in 7 generated / 7 distinct states, bringing the mutation suite to 35 configurations across 68 total TLC profiles). The handoff model adds two: accepting a snapshot without signed authority, and accepting an obsolete backlog end. The two-socket model adds two more: accepting a completion from the old socket and releasing the guest on the old ACK. Four further mutations delay the first offer, accept a stale socket close, nominate a guest before it completes replay, or renew the deadline during restart. Each produced its expected counterexample. The `Reinvite` model adds three checks: consuming a second offer with the first refusal receipt, replacing the stored invitation anchor on restore, and accepting a bootstrap from another admitted signer. Its positive witness activates a restored guest under the successor after a delayed refusal receipt.

`HostPath` abstracts one host, a guest, two sockets, and two challenge values. A timeout changes the path to *suspect*, not the owner. Only the nominated participant can accept. Three mutations admit an old socket, wrong challenge, or non-host reply; each violates safety. A fourth leaves a permanently silent host cycling forever and violates `SilentProgress` under weakly fair alarm dispatch. The positive witness includes socket replacement, Worker restart, suspicion and acceptance. Alarm fairness neither schedules a browser on a suspended phone nor bounds wall time.

`IdleRetirement` separates deletion, dispatch and observation. It allows an interruption at any dispatch position, a disappearing peer, and a socket with the wrong device, connection or authentication state. Five weakened variants lose the retry record, suppress wakeup or relax one binding. Each violates the expected property. With fair dispatch and at most one restart, a continuously attached original socket gets a send attempt; observation is not guaranteed. A separate trace reaches both observations after a mid-dispatch restart.

Reachability probes answer a different question: can the unmodified model make progress? Two traces recover a guest under a successor or on its second connection. Four more reach host-first recovery despite a stale close, guest-first nomination without promotion, acceptance after replay, and refusal followed by another candidate’s acceptance. Two further witnesses reach a fourth host after removal and policy renewal, and a fourth replacement with old receipts still in flight. None establishes that all executions terminate. Focused models are not multiplied into the composed state count.

Exact model sources, configurations and traces are recorded in the [edition 17 verification records](https://github.com/slee1996/pillowfort/blob/main/paper/evidence/qualification-r17/qualification.json) (retaining the [edition 16 records](https://github.com/slee1996/pillowfort/blob/main/paper/evidence/qualification-r16/qualification.json) and [edition 14 bundle](https://github.com/slee1996/pillowfort/releases/download/protocol-v4-cs1-evidence-2026-11-23-r14/Pillowfort-Protocol-v4-CS1-R14.zip) for earlier runs). The [technical appendix](https://github.com/slee1996/pillowfort/blob/main/paper/Protocol-Technical-Appendix.pdf) specifies concrete fields and transitions; the [verification matrix](https://github.com/slee1996/pillowfort/blob/main/paper/Protocol-Verification-Matrix.md) distinguishes model coverage from implementation tests and unmodeled obligations. The reduced M3 model omits concrete historical-removal IDs and receive-before-close event scheduling; the composition does not establish consensus among arbitrary client host/epoch views.

Browser faults and executable OpenMLS chaos testing exposed implementation states absent from TLC: earlier browser cuts surfaced a completion ID that outlived its socket, cleanup discarded on roster absence, and reconsumption of an already-applied Remove immediately after close. Across editions 16 and 17, the in-process real-OpenMLS client chaos suite ([`test/participant-chaos.test.ts`](https://github.com/slee1996/pillowfort/blob/3b98626425187029151659ef7ea681ef7cfcb41c/test/participant-chaos.test.ts), 8 scenarios, 765 assertions on OpenMLS `0.10.0` PQ suite `0x0020`) uncovered eight additional defects — mid-admission joiner disconnects closing the host, terminal close on a superseded `backlog-end`, a premature mutation guard on expired-admission cleanup, a zombie-removal rollback validation deadlock, disconnected pending joiners reported as activated in `room-state-snapshot`, live non-self `member-lifecycle` crashes during replay, incomplete post-proof reconnect barrier/rollback cleanup, and (in edition 17) hedged ML-DSA-44 signing randomizing `memberBinding.proof` across Welcome-drop reconnects and breaking idempotent `join` retries (fixed via FIPS 204 Section 5.2 deterministic signing). The model proofs and implementation regressions remain distinct evidence; none of these implementation defects is claimed as a TLC or TLAPS discovery. The earlier restored-application and explicit-shutdown regressions remain in the artifact.

The remainder records the broader analysis plan and properties. A listed obligation is not automatically a proved property: consult the coverage matrix for the executed subset. Deadlock checking was explicitly disabled for these safety runs; no unrestricted idle action is used to manufacture a liveness result.


## 1. Verification objective

Can admission, delivery, recovery, and host transfer interleave with crashes, retries, expiration, and disconnection without accepting the wrong identity, losing an acknowledged transition, or granting unauthorized authority?

Use **TLA+ with the TLC model checker** for this coordination layer. Keep cryptography abstract: valid signatures and MLS transitions are checked capabilities, not reimplementations of ML-DSA-44, X-Wing, or MLS. This can find state-machine errors; it cannot establish cryptographic security or correctness of the browser, storage engine, or deployed implementation. [TLA+ overview](https://lamport.azurewebsites.net/tla/tla.html)

Start with four small models, then compose them. Add removal barriers before making claims about the combined membership protocol. Avoid starting with the entire application or game engine.

## 2. Model boundaries and state

Keep **client volatile state**, **client committed state**, **relay volatile computation**, **relay committed state**, and **in-flight effects** separate. Otherwise a model can accidentally make a network send and two independent storage writes atomic, hiding the failures being investigated.

| Model variable | Meaning and implementation anchor |
|---|---|
| `member[d]` | Relay lifecycle, admission phase, resume phase and credential binding; `SecureRelayMemberStateV4` |
| `roster[d]`, `epoch[d]` | Device d’s authenticated MLS view; retain per-device views rather than assuming instant agreement |
| `hostRelay`, `hostView[d]` | Committed relay authority and each device’s signed application view |
| `grant` | Current request/token/device/connection/order/expiry binding; `currentGrant` |
| `pending` | Pending application or commit and its exact message identity |
| `outbox[d]`, `rollback[d]` | Client operation, pre-transition state, and retained result context |
| `backlog[d]` | Ordered delivery entries, including results, authorizations, and historical removal markers |
| `resume[d]` | Owning request, reconciled snapshot, exact terminator, and completion status |
| `transfer` | Authorization ID, source host, target, offer message ID and expiry; `pendingHostTransfer` |
| `succession` | Current signed host policy, immutable admission order, attempted candidates, and exact outstanding offer authorization |
| `removal` | Device/admission binding and exact Remove commit; `pendingZombieRemovals` |
| `identity[d]` | Provisional, authentication-ambiguous, or established durable identity |
| `storeRevision[d]`, `lockOwner` | Compare-and-swap and room-scoped exclusive mutation ownership |

Names above are **model abstractions**, not a new wire schema. Keep event IDs, envelope message IDs, request IDs, admission IDs, authorization IDs, room instances, and connection IDs distinct.

Represent signatures as immutable authenticated tuples. An adversary may replay tuples or sign for a device it controls; it cannot manufacture an honest device’s signature. Represent an MLS membership transition by its bound predecessor/successor state and evidence, not just a Boolean “encrypted.” Do not infer transcript agreement from valid cryptography.

## 3. M1 — ordered delivery and crash recovery

**Conceptual operation states:** idle → grant requested → grant issued → sender transition stored → frame pending → result retained → result stored by sender → ACK recorded → settled. Rejection takes a stored rollback path; request cancellation is a terminal result bound to that exact request.

These phases describe a distributed operation, not one global enum. Sender and relay can be at different phases while messages are in transit.

**Actions:** request/issue/expire grant; persist sender transition; transmit frame; persist relay pending state; automatic host preview; persist accept/reject result; emit delivery; persist sender result or rollback; emit/process exact ACK; cancel blocked order request; retry; disconnect; crash; restore.

**Safety properties:**

- **M1.1 — Exact grant:** when a frame consumes a grant, it matches the grant’s room, request, token, device, connection and order and satisfies its expiry check. The pending/accepted operation retains that binding after consumption. At most one unconsumed current grant exists.
- **M1.2 — Persist before effects:** a transmitted mutation has the required committed sender state; relay delivery effects follow the corresponding relay write; an ACK follows the client write it acknowledges.
- **M1.3 — Stable outcome:** an accepted outcome is not silently changed to rejection on replay. Rejection does not roll back unrelated later accepted work.
- **M1.4 — Prefix ACK:** removing delivery backlog entries requires the exact acknowledged front prefix, not an arbitrary later ID.
- **M1.5 — No duplicate application:** repeating the same delivered operation cannot apply its application effect twice within the modeled retained-state lifetime.

**First adversarial schedules:** crash after sender storage but before send; lose the acceptance ACK; crash after relay storage but before effects; replay a grant from an old socket; lose an `order-cancelled` result; fail storage after result receipt; retry while a membership barrier blocks the request.

**Source anchors:** contract sections on causal ordering and persistence; relay grant/pending/backlog records; engine durable mutations and controller result handling. See the bundled source map.

## 4. M2 — admission and identity ambiguity

**Conceptual admission states:** no request → invitation-authenticated pending device → explicitly approved → Add committed → targeted Welcome → bootstrap applied → profile proof verified → active. Rejected, expired and cancelled attempts do not become active; retry requires the specified fresh-admission context.

Model identity persistence alongside admission: provisional → authentication-ambiguous before transmission → established after authoritative reconciliation. Do not model every disconnect as rejection.

**Actions:** submit bound Hello; authenticate invitation; verify exact binding; authorize the device; persist Add; deliver/process commit; persist targeted Welcome/bootstrap; send/verify profile proof; activate; expire/cancel; reload; recover ambiguous identity; attempt conflicting admission.

**Safety properties:**

- **M2.1 — Activation evidence:** activation requires host authorization of the exact device, a matching authenticated membership transition, and the corresponding verified joining proof.
- **M2.2 — Immutable binding:** no transition substitutes the room instance, credential, KeyPackage digest, target or admission ID under an earlier authorization.
- **M2.3 — Pending is not active:** pending admissions cannot send normal member traffic or use active-device resume.
- **M2.4 — Single use:** an admitted KeyPackage digest cannot be reused, including after retirement or retry. Exhaustion refuses admission rather than recycling history.
- **M2.5 — Preserve uncertainty:** a possibly accepted identity is not erased as “unsent,” replaced automatically, or evicted to make space for another attempt.

Treat bootstrap redaction as an abstract projection that excludes pre-admission chat/drawing fields. Check the concrete projection separately with tests; a state-machine abstraction alone cannot prove that every serialized field is redacted.

**First adversarial schedules:** disconnect after invitation authentication; crash after Add but before Welcome; replay a proof for another admission; reload immediately after auth transmission; receive late rejection for an older attempt; saturate unresolved-identity storage; cancel after an attempt may already have reached the relay.

**Source anchors:** contract admission and durable-client-state sections; invitation/member bindings; controller admission and engine persistence handling.

## 5. M3 — exact resume and removal barriers

**Conceptual states:** disconnected → device-authenticated replay phase → backlog prefix applied → authority snapshot reconciled → exact terminator observed → completion sent → completion acknowledged → outbound enabled.

An empty backlog follows the same protocol, using its owning resume request as the terminator sentinel. Model snapshot reconciliation explicitly; merely receiving a snapshot is not success.

**Actions:** authenticate retained device; enter replay phase; deliver entry; persist entry; ACK prefix; deliver historical removal marker and matching Remove commit; reconcile roster/host snapshot; deliver `backlog-end`; send/accept completion; retry; process final encrypted frame followed by close.

**Safety properties:**

- **M3.1 — No early work:** ordinary outbound work remains blocked until exact resume completion is acknowledged.
- **M3.2 — Exact completion:** completion binds the current room, device, connection/request context and reconciled terminator; an old completion cannot release a new replay phase.
- **M3.3 — No relay-only authority:** a snapshot cannot invent MLS membership, erase a member without matching removal evidence, or replace signed host authority.
- **M3.4 — Historical causality:** the required removal marker precedes its associated commit and survives the retirement/replay lifecycle that still needs it.
- **M3.5 — Receive before close:** earlier received authenticated work is processed before a subsequent close is reconciled; close does not discard a final removal or retirement event.

**First adversarial schedules:** empty-backlog replay with a stale sentinel; disconnect between snapshot and terminator; deliver a Remove commit after pruning its marker; final self-removal immediately followed by socket close; recover with a stale local revision or lost Web Lock.

**Source anchors:** contract exact-resume and historical-removal sections; relay `resumePhase`, `resumeRequestId`, backlog, and removal records; serialized controller receive/close handling.

## 6. M4 — manual handoff and consent-based succession

**Manual states:** no offer → signed offer recorded → bound authorization retained → target authorization stored → signed acceptance pending → outgoing-host validation → relay switch committed → views reconcile.

**Disconnection states:** host policy committed → owning host socket closes → if eligible, old identity fenced and offer persisted together → earliest eligible member receives the pillow → authorization persisted and delivery acknowledged → explicit acceptance or refusal → signed response verified. Acceptance commits authority and initiates former-host removal; refusal advances to the next eligible candidate. Exhaustion retires the room.

Use authenticated admission order. Reconnection does not change it. Only a current host-signed policy authorizes succession offers; room membership alone is insufficient. Unavailable candidates are skipped. Refusal or expiry advances to the next eligible, unattempted candidate. Every member may refuse; universal refusal collapses the fort. Delivery acknowledgment is not acceptance.

[`f03fa147`](https://github.com/slee1996/pillowfort/tree/f03fa147f79847dda5dac5b0a8ed37c8d040cee5) retains the 120-second recovery window only while no candidate is eligible. `M4Succession` now fences and persists the first offer atomically when the owner disappears or an eligible guest completes replay first. `ReconnectRace` distinguishes the old socket from its replacement, guest replay from activation, and stored offers from delivery and choice. The deadline belongs to the stored offer, not to the restarted instance. `ReconnectRace` starts at detection; the separate `HostPath` model checks eventual suspicion, not real-time scheduling.

**Actions:** publish/replace signed policy; offer a manual target; disconnect/resume host; expire unclaimed recovery; fence the absent identity; select the earliest eligible candidate; retain/deliver/store a 30-second authorization and ACK its delivery; explicitly accept or decline; sign and verify the exact response; commit authority only on acceptance; advance the offer on refusal; retire on exhaustion; deliver outcomes; overflow another member's backlog; complete exact MLS removal; replay a marker; deliver retirement lifecycle; publish a successor policy.

**Safety properties:**

- **M4.1 — Scoped authority:** a transfer has either a matching signed manual offer or a current signed succession policy, plus the intended admitted target's signed acceptance bound to the exact authorization.
- **M4.2 — Explicit consent:** neither disconnection, timeout, membership, delivery ACK, nor offer receipt establishes host authority. A fresh explicit acceptance is required. Refusal must preserve the refusing member's status and must never promote that member.
- **M4.3 — Persisted switch:** authority and capability consumption precede dependent delivery effects. Unrelated backlog overflow cannot revoke an accepted transfer.
- **M4.4 — Mode-specific removal:** manual handoff retains the old host as a member. Post-disconnection succession fences the disconnected identity and requires the corresponding exact MLS Remove; neither path creates a replacement room or identity.
- **M4.5 — Reconcile views:** a snapshot cannot substitute an unknown policy, target, capability, or host view for the client's authenticated state and exact in-flight acceptance.
- **M4.6 — Honest-relay priority:** selection uses the earliest eligible admitted device in the current policy, independent of UI sorting and reconnect time; expired attempts are not silently retried as new grants.
- **M4.7 — Tenure binding:** an earlier host policy cannot authorize succession after the host changes. Capability expiry, role changes, and old-host resume races cannot produce two accepted authorities at an honest relay.
- **M4.8 — Barrier completion:** a repeated lifecycle notice may release a matching historical marker after local removal; it does not acknowledge an outstanding Remove or retirement request. Ordinary work remains blocked until the exact cleanup receipt. Only authorized succession may bypass the barrier to restore its coordinator.

Do **not** require every device's host view to change simultaneously. Temporary differences while acceptance and results propagate are legitimate. Check one authoritative host at an honest relay and allowed per-client reconciliation states. Signatures cannot prove that another endpoint is offline.

**First adversarial schedules:** substitute target, policy, choice, or authorization; replay a prior-tenure policy; cross the grace boundary during resume; disconnect the first candidate; refuse then attempt stale acceptance; expire an offer before acceptance; lose a refusal result; let all members refuse; lose the accepted result; overflow another recipient during transfer delivery; replay a removal marker between the Remove ACK and retirement completion; crash before the successor refreshes its policy.

**Source anchors:** bundled `secureGameReducer.ts` succession cases; relay `continueHostSuccession`, `expireActiveDisconnects`, signed-response handling and retirement completion; engine delegation/context checks and durable controls; controller automatic policy/offer presentation and explicit acceptance/refusal actions.

The `OutcomeRecovery` witness stores a rejection, crashes, restores and then accepts another ciphertext without rewinding the sender generation. `HistoricalCleanup` explores two independent retirements, repeated receipts and historical replay before and after close. Three outcome and four cleanup mutations must violate safety. These are symbolic tuples, not real MLS keys. The [production relay observer](https://github.com/slee1996/pillowfort/blob/3b98626425187029151659ef7ea681ef7cfcb41c/verification/relay-conformance.ts) separately checks concrete fields, preconditions and effects across both the 74-test ML-DSA-44 regression corpus (2,179 accepted / 40 rejected steps) and a 20-room stateful conformance fuzzer (`test/relay-conformance-fuzz.test.ts`, 136,467 assertions); coverage of all frame kinds is not complete refinement.

## 7. Composition and assumptions

Compose in this order: **M1 → M1+M2 → M1+M2+M3 with removal → all four.** Each stage must preserve the earlier properties, not merely pass its own isolated checks.

Check that admission/removal/transfer barriers block or cancel conflicting work without losing the exact cancellation needed to release a client intent. Model storage writes and network effects as separate steps. A browser crash restores its committed state, not its pre-crash heap. A hosted-runtime loss destroys the memory-only identity; it does not restore browser-style durable crypto state.

Use two distinct fault profiles:

- **Coordination profile:** honest relay, honest participating devices, unreliable network, crashes, storage failure, retries and timeouts. Check safety across failure schedules.
- **Adversarial-delivery profile:** relay/network may withhold, replay, selectively deliver, or present inconsistent metadata. Check local authentication/binding rejection. Do not assert global consensus, complete transcript delivery, or availability; the protocol does not provide those guarantees.

For liveness, state assumptions separately: eventual storage success, sufficient capacity/fresh identifiers, fair processing, and timely delivery before relevant deadlines. Succession additionally requires honest relay eligibility decisions and a willing, available candidate covered by the current policy. An offline original host need not prevent progress; universal refusal deliberately terminates the room. Fairness alone cannot guarantee completion if every grant expires before use.

Check expected terminal/blocked conditions explicitly. Do not add an unrestricted idle action simply to make deadlock checking pass.

## 8. Bounds, counterexample checks, and completion criteria

Begin with a host, an existing member and a joiner; two connections per reconnecting identity; two room instances; a few distinct operation/admission tokens; and backlog capacities of one and two. Bound operation count and refuse fresh allocation on exhaustion. Never wrap sequence numbers or recycle identifiers to shrink the state space.

Represent time as relevant deadline regions—before, at, and after expiry—and preserve monotonic clock constraints. Add configurations with larger bounds, multiple queued operations, and competing admission/removal/handoff work. Small-model success is evidence within those configurations, not a proof for arbitrary room size or unbounded execution.

Check that the model is sensitive to the failures it claims to cover. Deliberately remove one safeguard at a time and require a counterexample: persist-before-ACK, exact grant binding, snapshot reconciliation, single-use KeyPackage tracking, or transfer-target binding. These mutations test the sensitivity of the model, not the exploitability of the implementation.

For each trace, distinguish model error, implementation error and an explicit limit. Map the sequence to storage and network boundaries. Turn a reproducible implementation fault into a regression and rerun the affected models.

**A completed analysis must publish:** the source snapshot, readable specifications, exact TLC/tool versions and configurations, abstraction assumptions, checked bounds, named properties, state/transition counts, outcomes, counterexample traces and their disposition, and implementation mappings. Record excluded properties and intentional liveness limits alongside successes.

Deployed implementation: [Secure-room contract](https://github.com/slee1996/pillowfort/blob/main/docs/SECURE_ROOM_PROTOCOL_V4.md), [Relay types and transitions](https://github.com/slee1996/pillowfort/blob/3b98626425187029151659ef7ea681ef7cfcb41c/src/secureRelayV4.ts), [Participant controller](https://github.com/slee1996/pillowfort/blob/3b98626425187029151659ef7ea681ef7cfcb41c/src/participant/secureRoomController.ts), [Participant engine](https://github.com/slee1996/pillowfort/blob/3b98626425187029151659ef7ea681ef7cfcb41c/src/participant/secureRoomEngine.ts), [Application reducer](https://github.com/slee1996/pillowfort/blob/3b98626425187029151659ef7ea681ef7cfcb41c/src/secureGameReducer.ts).

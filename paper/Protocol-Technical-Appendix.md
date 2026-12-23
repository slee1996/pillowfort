# Pillowfort v4-CS1: Wire Contract and Failure Semantics

<div class="subtitle">Protocol v4 · Profile CS1 · Post-Quantum Suite 0x0020 · Evidence edition 17 · 23 December 2026</div>

This appendix specifies the consent-based succession profile of protocol v4. It separates required wire checks, endpoint persistence, relay decisions, and recovery outcomes. The verification records contain the exact source references, executable M1–M4 models, configurations, counterexamples for deliberately weakened models, implementation tests, stateful relay fuzzing, real-OpenMLS client chaos tests, and browser measurements. Eight inductive proof modules cover the abstract safety machines, not all implementation behavior or the cryptography.

**Implementation:** [`3b986264`](https://github.com/slee1996/pillowfort/tree/3b98626425187029151659ef7ea681ef7cfcb41c) (TLAPM pin [`f82283fc`](https://github.com/slee1996/pillowfort/tree/f82283fc234068b9ebeda0e7c27c1044d8072dc2)). The [claim-to-test matrix](https://github.com/slee1996/pillowfort/blob/main/paper/Protocol-Verification-Matrix.md), [state-machine analysis](https://github.com/slee1996/pillowfort/blob/main/paper/Formal-State-Machine-Analysis.pdf), [verification records](https://github.com/slee1996/pillowfort/blob/main/paper/evidence/qualification-r17/qualification.json) and [hardening report](https://github.com/slee1996/pillowfort/blob/main/paper/Protocol-Verification-Hardening-Report.html) identify tested contracts and exclusions. Historical experiments retain their own revisions.

## A. Profile and interoperability

**Profile identifier: `pf-v4-cs1` (9 November 2026).** The transport version remains `4`; the profile identifier is a specification label, not a negotiated wire field. All participants and the relay must implement this profile. The integer `4` alone does not establish mixed-version compatibility.

| Contract | Earlier host-available design | v4-CS1 |
|---|---|---|
| Planned transfer | Signed offer and target acceptance; outgoing host validates | Unchanged |
| Host disappears | No disconnected-host delegation in that design | Offer the role immediately on observed host loss if a signed-policy candidate is available |
| Recipient consent | Explicit acceptance | Explicit acceptance or refusal, including after host loss |
| Public application metadata | Ordinary application content remains inside MLS | Only signed succession policy/response metadata may appear in `authorityEvent` |
| Strict-schema compatibility | Does not recognize the added event variants and sidecar fields | Requires matching endpoints and relay; no legacy fallback |

This is a wire-affecting profile extension, not an editorial reinterpretation of the old overview. Unknown-field rejection means older parsers cannot be assumed to interoperate. Use a coordinated deployment and recreate rooms when changing incompatible profiles. No claim is made that a profile label automatically negotiates that migration.

## B. Encoding, identities, and signatures

IDs are canonical unpadded base64url encodings of 16-byte values. Public FIPS 204 ML-DSA-44 keys are 1,312 bytes; ML-DSA-44 signatures are 2,420 bytes (invitation/member-binding proofs use FIPS 204 Section 5.2 deterministic signing, `rnd = 0^32`, so idempotent setup/join retries preserve exact frame digests). A room instance is distinct from its human room code. An application event ID is distinct from the outer envelope message ID and from an authorization or grant token. Succession authorization IDs are derived as specified in F.2; they are not independently allocated random IDs.

### B.1 Signed application event

The unsigned object has **exactly** these fields:

| Field | Type and check |
|---|---|
| `v` | Integer `4` |
| `roomInstance` | 16-byte room-instance ID; equals the receiving engine's room |
| `eventId` | 16-byte unique event ID |
| `deviceId` | 16-byte device ID; equals the authenticated MLS sender |
| `deviceSequence` | Positive safe integer; checked against the member's retained sequence |
| `logicalOrder` | Positive safe integer; equals the order attached to the accepted frame |
| `content` | Exactly one recognized, bounded content variant |

A signed event adds only `signature`. Sign:

```
UTF8("Pillowfort Secure Room Application Event v4\0" + canonicalJson(unsignedEvent))
```

`\0` denotes one NUL byte, not the two printable characters backslash and zero. Canonical JSON sorts object keys, preserves array order, rejects negative zero/non-finite numbers, requires NFC strings and valid Unicode, and rejects unknown/non-data properties. The supported subset is bounded to depth 16 and 8,192 encoding nodes; application events are at most 60 KiB. Verification enforces exact canonical 1,312-byte ML-DSA-44 public keys and 2,420-byte signatures before executing FIPS 204 verification. A valid signature is necessary, not sufficient, for an authorized transition.

### B.2 Invitation/member binding and resume

The invitation-authentication key signs UTF-8 JSON of this ordered array:

```
["pillowfort:secure-room-member-binding:v4", 4, 32,
 mode, roomId, roomInstance, deviceId, admissionId,
 signaturePublicKey, keyPackageDigest]
```

`mode` is `founder` or `admission`. `keyPackageDigest` is SHA-256 of the exact MLS KeyPackage bytes, encoded as canonical base64url. The immutable binding is checked against the actual KeyPackage and authenticated MLS credential; possessing an invitation is not host approval.

A retained device proves resume with its device signing key over:

```
["pillowfort:secure-device-resume:v4", 4, 32,
 roomId, roomInstance, deviceId, connectionId, requestId, challenge]
```

The server challenge is 32 random bytes. Invitation-key authentication cannot replace this proof for an established device.

Losing all device keys is not a resume. A guest must use a fresh device key and KeyPackage and receive a new approval. If the old profile still holds the requested name, the guest signs a distinct name in its join proof (the first free numeric suffix, case-insensitive, within 24 Unicode scalar values). The guest sees its accepted name; mentions use that name. Neither the name nor the invitation restores the old device or its chat history.

## C. Ordered frames and relay decisions

An envelope has exactly `v`, `suite` (`32`, i.e., `0x0020` `MLS_128_MLKEM768X25519_CHACHA20POLY1305_SHA384_MLDSA44`), `roomInstance`, `messageId`, `route`, `payload`, plus `to` only for device routing. `payload` is a complete MLS wire message (up to 128 KiB), or the specified Welcome/tree admission bundle (up to 256 KiB). The relay payload bound is 256 KiB; the complete WebSocket frame bound is 384 KiB (per-device backlog 512 KiB; persisted relay state 8 MiB; wrapped client MLS snapshot 16 MiB).

A wire grant contains `v:4`, `suite:32`, `roomInstance`, `requestId`, `tokenId`, `deviceId`, `logicalOrder`, and `expiresAt`. The relay additionally binds the grant to the authenticated socket's **server-held `connectionId`**. That connection binding is not an extra wire-grant field. Only one current grant exists. The signed event commits to room/device/order, not to every grant field; the remaining grant checks are relay-state checks.

Before issuing an ordinary non-host grant, the relay also requires the current host to be connected with an empty delivery backlog. Otherwise it retains the exact queued request until a host delivery ACK or host resume completion makes preview possible. Issuing that grant early is unsafe for progress: a faster guest socket can submit before the host ACK arrives and receive `recipient-unavailable`. The exact preauthorized disconnection-succession candidate is exempt because its signed response deliberately does not require the offline host's preview.

For an ordinary application frame:

```
{kind:"relay", relayKind:"application", grant, envelope}
```

The relay validates socket ownership, active membership, empty sender delivery backlog, route, current grant, exact order, expiry, barriers, and replay fingerprint. An ordinary non-host frame is retained for host preview. Host software inspects a temporary MLS engine, verifies the event and legal transition, and signs no replacement message: it sends an exact `application-decision` referring to that pending frame. Relay acceptance is persisted before dependent effects; recipients independently validate and persist before acknowledging.

### C.1 M1 transition contract

| Starting condition / input | Guard | Durable mutation | Emission / recovery |
|---|---|---|---|
| Ready; local action | Active, resume complete, applicable barriers absent | Retain post-encryption MLS state, exact ciphertext, event, outbox, application rollback context | Send only after write; restart retries that operation, not regenerated ciphertext |
| Guest queued; host prefix pending | Current host must be connected and have acknowledged prior delivery | Retain exact request; no unusable grant | Host ACK/resume completion releases the queued grant |
| Ordered frame arrives | Exact room/device/socket/grant/order/expiry and route | Consume grant; retain pending frame or accepted result | Non-host ordinary frame goes to host preview |
| Host decision | Current host, exact pending message/order and unexpired approval | Store accepted/rejected outcome and replay fingerprint | Fan-out/result only after relay commit |
| Accepted result | Exact locally pending operation and order | Clear matching outbox/rollback; retain advanced MLS state | ACK after local write; release dependent work |
| Application rejection | Exact pending application | Restore application metadata; **do not restore old MLS sender state** | No sender-generation reuse |
| Outbound membership/update commit rejected | Exact pending commit | Retire local identity instead of restoring prior epoch | Fresh admission required; no epoch rollback |
| Duplicate frame/result | Same retained ID and fingerprint | Preserve original outcome | Retransmit/reconcile; never apply application twice |
| Ordinary delivery ACK | Exact retained backlog prefix | Remove only that prefix | Later or unknown IDs cannot erase unapplied entries |

## D. M2 admission transitions

| State / input | Required binding or guard | Durable result and recovery obligation |
|---|---|---|
| Invitation-authenticated request | Exact room/device/admission/credential/KeyPackage binding; package digest unused | Pending record; not active and cannot device-resume |
| Host approves | Exact still-pending request and fingerprint; explicit caller authorization | Host may obtain Add grant; no Add before approval |
| Add committed | Current host; exact admission; supported one-member delta and update path | Admission enters `awaiting-welcome`; accepted Add creates cleanup obligation on cancellation |
| Welcome delivered | Exact admission and Add message; device-only route | Joiner persists MLS state and Welcome provenance |
| Bootstrap applied | Expected founder/host; exact admission and Welcome | History-redacted application snapshot; barrier remains |
| Profile proof submitted | Matching proof grant, device, Welcome, admission, MLS credential and signature | Retained proof pending host verification |
| Activation | Current host verifies exact proof and signing key (`pending` or post-proof `disconnected` admission) | Active membership (or `disconnected` with `resumeStatus="active"` and buffered `application-result: accepted`); complete admission barrier |
| Transient joiner disconnect | Joiner socket drops after `join`, `Add`, `Welcome`, or `join-proof` | Retain `activeAdmissionBarrier` and report unactivated member as `pending` in peer `room-state-snapshot`; queue offline `Welcome`/`bootstrap`; mint deferred `proofGrant` on idempotent `join` reconnect, or reconcile post-proof activation via device-proof `resume` |
| Expiry/cancellation | Exact pending request at any phase | Never activate; post-Add cancellation schedules exact historical MLS removal (and rollback validation strips the expired unbootstrapped admission entry when persisting `Remove`) |
| Authentication transmission/reload | A frame may have committed remotely | Retain `authentication-ambiguous` identity; reconcile the same artifact, never silently replace it |

After a handoff, an admitted member can export a new private link. Its fragment adds `host=<roomInstance>.<deviceId>.<signaturePublicKeyDigest>` (canonical unpadded base64url; 16, 16 and 48 bytes — 110 characters total), where `<signaturePublicKeyDigest>` is `SHA-384("pillowfort:secure-host-pin:v4\0" || signaturePublicKeyBytes)` over the 1,312-byte ML-DSA-44 public key. The sharer reads the current host from settled signed room state and its credential from the MLS roster. Without this field a new join trusts only the invitation-authorized founder. With it the joiner retains the exact pin with its encrypted KeyPackage, still verifies the founder binding, and checks the pinned device and SHA-384 key digest against the Welcome roster and signed bootstrap sender. It never learns its trust anchor from the relay. The optional `join.expectedHostId` lets the relay refuse an obsolete link before Add (`invitation-host-changed`); it is a routing guard, not proof of authority. An existing admitted device resumes with its own identity, not a new invitation.

The first-party host approval window is 180 seconds; relay admission expires at 185 seconds from joining. Delay consumes the five-second completion margin. Expiry does not authorize reuse of the old approval, fingerprint, KeyPackage, or invitation-bound request.

## E. M3 resume and peer disagreement

| State / input | Guard and local obligation | Relay obligation |
|---|---|---|
| Retained device reconnects | Device-key proof binds current connection, request and challenge | Enter `pending` / `replaying-backlog`, not active |
| Replay entry | Verify original sender, exact metadata, MLS transition and replay identity; persist before proceeding | Retain backlog until exact replay completion |
| Historical Remove | Marker matches exact `(deviceId, admissionCommitMessageId)` and removal commit | Replay causal marker before its commit, even after original target retirement |
| Snapshot | Reconcile roster, signed host view, current transfer and removal evidence | Snapshot alone cannot create MLS membership or host authority |
| `backlog-end` | Snapshot reconciled; terminator matches the received replay boundary | End ID is final replay entry, or the owning resume request for an empty replay |
| `resume-complete` | All preceding replay work persisted; exact terminator | Atomically activate and clear replay backlog, then emit completion ACK; if concurrent traffic advanced the backlog after `backlog-end`, reject with `invalid-reference` so the participant clears the stale request and reconnects for a fresh boundary |
| Live non-self `member-lifecycle` during replay | `replayingBacklog === true` and `deviceId !== engine.deviceId` | Ignored during replay (self-retirement remains immediate); causal backlog replay and `room-state-snapshot` reconcile peer membership authoritatively |
| Active lifecycle repeated for an already admitted member | Verify roster/profile; with no matching admission barrier this is a no-op, including while an application is pending | This signal does not acknowledge or replace that application; accepted `join-proof` also clears the joiner's own admission barrier and retained join entry |
| Socket replaced before its completion ACK | Discard the old outstanding completion ID, not committed replay or device state. Process a fresh snapshot and terminator even if the end ID is unchanged. | An earlier socket cannot activate this connection |
| Completion ACK | Matches the completion issued on this socket; a delayed earlier ACK cannot release sends | Ordinary outbound work may resume |

Roster absence is not a receipt. A successor can see the former host absent from both rosters before the relay has cleared its removal marker. A pending Remove retains its original device/admission binding on retry. After the commit result, the successor retries its stored `retire-member` request and withholds new ordinary grants until `frame-accepted` names that request. Neither a snapshot nor a duplicate `retired` notice substitutes for it. An observer that already applied the Remove verifies the full delivery digest on replay; it does not require or consume a second marker for a completed removal.

**Replay does not send separate ordinary `delivery-ack` frames for each replayed entry.** The exact `resume-complete` terminator acknowledges that replay. Sending an independent prefix ACK first can change the relay's expected boundary; that is not the controller's protocol.

If one endpoint rejects an incoming commit, its engine restores its last valid committed snapshot and the controller fails that connection closed. It does not acknowledge the rejected delivery or continue ordinary sending. Other members may already have advanced. There is no automatic epoch merge, rollback of those peers, or quorum agreement protocol. Replaying a consistently invalid commit is not a repair mechanism. An irrecoverably divergent member needs fresh admission after retirement; loss of the necessary coordinator/state can require room termination. Outbound commit rejection and inbound validation failure are different cases and must not be conflated.

An unstorable incoming commit is not acknowledged. A group-delivered join proof records committed activation; its exact authenticated replay can release the matching barrier before later traffic. This recovers an intact prior state, not an arbitrary MLS fork. An unrelated active-lifecycle signal must not attempt an admission mutation: doing so would reject a returning device's durable application before its retry/result reconciliation.

## F. M4 host transfer and public sidecars

For a planned handoff, a refusal is an ordinary signed, encrypted `host-transfer` application event. Only after the outgoing host validates the target’s refusal may its authenticated `application-decision` carry `decision:"approve"` and `declinedAuthorizationId`. The relay consumes the matching outstanding manual offer in the same decision; it does not change authority. Duplicate decisions retain the original outcome and cannot cancel a later offer. A pending catch expires at the earlier of its normal decision deadline and the offer expiry; it cannot transfer authority after either. This receipt is not the signed succession response used after disconnection.

### F.1 Exact application content

```
{type:"host-succession-policy", deviceIds:[...]}
{type:"host-succession", action:"accept"|"reject", policyEventId, authorizationId}
```

Both are full signed application events under B.1 and are encrypted as ordinary MLS application payloads. The policy list must equal authenticated admission order, excluding the current host and pending-removal members. Display ordering and reconnect time do not change priority. The list is an internal implementation detail, not a displayed queue or setting.

The public policy sidecar is permitted only on `relayKind:"application"`. A response uses:

```
{kind:"relay", relayKind:"host-transfer-accept", grant,
 authorizationId, envelope, authorityEvent:signedResponse}
```

The historical transport variant name also carries a signed **refusal** in this profile; the signed `action`, not that variant name, determines whether authority changes. Arbitrary chat/profile/game plaintext cannot be put into `authorityEvent`.

| Binding | Relay validation | Receiving endpoint validation |
|---|---|---|
| Signer | Sidecar key equals stored authenticated device credential | Inner signed device equals MLS sender and roster credential |
| Room and order | Sidecar room/order equal room and consumed grant | Inner room/order equal engine and delivered order |
| Policy | Current-host signature; eligible member IDs; retain policy event and outer frame IDs | Signed host policy and exact admitted order |
| Capability | Response's inner/outer authorization IDs equal current unexpired offer for that target | Decrypted response authorization/policy IDs equal delivered context |
| Retry | Outer canonical frame fingerprint includes sidecar, grant and ciphertext | Retained delivery digest rejects ID substitution |
| Consent | `action:"accept"` changes authority; `reject` advances offers | Apply signed choice, not delivery acknowledgment |

The relay cannot decrypt MLS to establish equality between public sidecar and encrypted plaintext. Honest first-party senders duplicate the same signed event; endpoints validate the protected event and its capability context. The implementation does **not** provide an end-to-end consensus certificate proving that every peer applied the same sidecar/event pair. An authorized malicious endpoint can equivocate or disrupt progress; bounded models assume honest participating endpoint logic. Do not infer Byzantine agreement from signatures or relay acceptance.

### F.2 Succession state transitions

| State / input | Guard | Persisted outcome / next step |
|---|---|---|
| Host connected; policy update | Host signature, exact current admission order, valid ordered application | Retain signed policy and outer frame message ID |
| Host disconnects | Owning socket closes or its negotiated path check expires; a signed-policy candidate is active and eligible | Fence old identity, cancel conflicting work, and persist the first offer in this transition; no pre-offer timer |
| No eligible recipient at disconnect | No signed policy or no active eligible member | Keep the host recoverable for at most 120 seconds. A returning eligible member starts the offer on exact resume completion; a host that resumes first keeps the role |
| Recovery expires | Host still absent; no eligible candidate | Retire the room; no role is assigned |
| Offer candidate | Current policy; first connected active eligible unattempted device | Persist attempted candidate and 30-second authorization; backlog delivery |
| Restart after offer commit, before dispatch | Original capability unexpired; its delivery still unacknowledged on the owning connection | Persist a one-shot delivery check with the offer. At four seconds, a still-unacknowledged owner is asked to reconnect; authenticated replay delivers the whole prefix with the original deadline. A healthy delivery does not wait four seconds |
| Authorization delivered | Exact policy/capability/offer binding | Candidate stores before delivery ACK; show catch-or-duck choice, not promotion |
| Candidate explicitly accepts | Valid signed response, target/socket/grant/order, current policy, unexpired capability | Commit new authority and consume capability **before** delivery; invalidate old policy; retire old host; retain exact removal marker |
| Candidate explicitly refuses | Same exact authorization checks | Consume that offer; keep refuser admitted; offer next eligible member |
| Offer expires/unanswered | Current offer reaches expiry | Next eligible unattempted member; never implicit acceptance |
| Exhaustion | No eligible authorized candidate | Retire room and close live connections: fort collapses |
| Successor cleans up | Exact former-host admission/Remove binding | Persist the Remove and its result; retry `retire-member` until the exact request is acknowledged |
| Successor refreshes policy | New host, reconciled membership, cleanup complete | Publish policy under the new host's own signing authority |

Authorization IDs are deterministic per policy/candidate:

```
base64url(SHA256(UTF8("Pillowfort host succession v4\0" +
 roomInstance + "\0" + policyEventId + "\0" + deviceId))[0:16])
```

The candidate has no authority merely because its position was selected. Host software automates policy maintenance and cryptographic validation, not the recipient's decision.

### F.3 Successor crash contract

| Crash boundary | Durable state | Returns within its reconnect grace | Never returns before grace expires |
|---|---|---|---|
| Relay switch committed; result not received/ACKed | New relay host; exact accepted result; candidate outbox; former-host removal marker; old policy invalid | Device resume reconciles exact result and retained cleanup, then publishes own policy | No new policy exists: room retires rather than reuse predecessor delegation |
| Acceptance reconciled; removal unstarted | New host and exact historical removal obligation | Resume, process marker, complete exact Remove and lifecycle notification | Same safe termination; uninterrupted availability is not promised |
| Removal accepted/completed; new policy not relayed | New host, removal outcome/control; possibly durable unsent policy ciphertext | Resume reconciles old socket-bound grant and retries/recreates the policy under a fresh valid grant | Room retires if no new policy was accepted |
| New policy accepted | New host's signed policy | Can resume only if no eligible recipient has triggered fencing | If a candidate is eligible, make the offer immediately; otherwise retire at expiry |

<figure id="fig-successor-crash">
<img src="assets/fig-07-successor-crash.svg" alt="Successor crash boundaries: restore the same device and finish cleanup within the grace, or retire the room without reusing the predecessor policy.">
<figcaption><strong>Figure 7.</strong> Successor loss before a new policy is accepted. The accepted authority switch is not reversed. Recovery uses the same durable identity and exact cleanup obligation; permanent loss without a current successor delegation terminates the room.</figcaption>
</figure>

**A dishonest relay can induce an authorized but unnecessary succession by falsely representing that a connected host is unavailable.** It cannot forge candidate acceptance, but acceptance is not cryptographic evidence that replacement was necessary. This consequence follows directly from making the relay the connectivity/deadline oracle.

### F.4 Terminal room retirement

A retired room has no host authority and no succession policy. Both explicit shutdown and exhaustion after host loss must clear the previous delegation before state validation and persistence. Keeping a signed policy after clearing its authorizing host produces an invalid snapshot; relaxing validation is not a repair.

| Starting state / input | Guard | Durable mutation | Emitted effect or retry |
|---|---|---|---|
| Current host sends `close-room` | Authenticated current host; own delivery backlog empty; `authorizationMessageId` references a retained accepted application | Retire members; clear host, succession policy, grant, pending transfer/operations and queued orders; retain exact control replay record | Validate and persist before terminal notification |
| Retired snapshot stored | Complete valid terminal state | Storage commit succeeds | Send `room-retired` to authenticated attached devices in the retired membership snapshot |
| Endpoint receives terminal notice | Exact room and authenticated transport | Retire local cryptographic state | Present terminal screen; ordinary sending remains unavailable |
| Exact close request repeated | Retained request and fingerprint match | Preserve retirement; do not revive delegation | Replay terminal outcome |

Applying the signed close application event precedes the relay's durable terminal notice; it is not evidence that retirement was stored. The production failure returned `persistence-failed` before that notice. The regression `persists explicit retirement after a signed succession policy was installed` failed before correction and now checks export/import, absent delegation, retired members and exact retry. A production browser execution at `c726c5e` confirms the terminal screen after an acknowledged signed policy. This concrete serialization path is not represented in the reduced TLC models.

When an idle room has connected members, the Worker commits deletion and a retry alarm in one transaction. The only delivery data retained are the original authenticated connection/device pairs. On wake it attempts the content-free `room-retired` notice only on sockets still bound to those pairs, then clears the record and retry alarm. A restart during fan-out may repeat a send. A send is not a receipt; offline, replaced or unreachable sockets are not promised notification.

### F.5 Detecting an unresponsive host

| State / input | Guard | Action |
|---|---|---|
| Unwatched → quiet | Open room, another connected participant, current host advertised `hostProbe:true` at authentication | Bind watch to this host and socket; schedule ten seconds |
| Quiet deadline | Same owner | Store a fresh canonical 16-byte nonce and a five-second deadline, then send `host-path-probe` |
| Retry deadline | Same owner, same outstanding challenge | Store a ten-second final deadline and retransmit the identical nonce |
| `host-path-reply` | Exact current authenticated host device/socket and nonce; before final expiry | Clear challenge and schedule the next ten-second check; do not touch the room idle deadline |
| Final deadline | Same owner, no valid reply | Commit the existing disconnect transition before closing the socket or emitting an offer; continue under F.2 |
| Owner replaced, another participant no longer connected, or room retired | Watch no longer applies | Replace or cancel the watch; an old nonce cannot establish reachability of a new socket |

The Worker writes this small record and its alarm in one transaction. Probes do not change MLS or ordering state. A healthy watched room incurs roughly one round trip and two small storage transactions per ten seconds; solo rooms incur none. A late alarm, storage outage, or throttled client prevents a wall-clock bound. An old client without the capability still relies on a transport close. Neither a timeout nor an acknowledgment transfers authority. Idle eviction is separate: storage deletion must commit before terminal notices or socket closure; an aborted transaction leaves the room intact.

## G. Executed model scope and implementation mapping

The models implement the existing plan's stages: M1 delivery; M2 admission/identity; M3 resume; M4 succession. `Coordination.tla` composes them in that order with admission, resume and host-availability send barriers. Separate state mutations represent persistence and network effects. Cryptography is an abstract authenticated capability; OpenMLS, IndexedDB and the transport are not formally verified by these models.

Standalone models explore their finite reachable graphs with up to two operation/KeyPackage tokens, backlog capacity two, three host/member identities, and before/after deadline regions. The staged profiles check 12-step prefixes and a 16-step configuration with a backlog of two. For the one-operation, one-slot domain, exploration also runs to a fixed point with all four machines enabled. These are safety checks; the full finite graph is not an unbounded proof. System-wide deadlock freedom, real-time liveness and repair of a permanently lost store are not established. The composed resume abstraction is an interlock, not a model of every repeated socket incarnation or all concrete host-view combinations.

The original staged profiles weaken seven safeguards individually: persist-before-send, grant connection binding, host preview readiness, single-use KeyPackages, snapshot reconciliation, transfer target binding, and membership send interlocks. Every weakened model must produce an invariant counterexample. These traces demonstrate sensitivity of the abstraction. The host-preview guard corresponds to a separately reproduced and fixed implementation race; the other mutations are not demonstrated implementation vulnerabilities.

`ResumeAcrossSuccession.tla` checks a narrower interaction beyond those staged runs: an ordinary guest reconnects across one accepted host change. The guest's signed replay evidence is distinct from the relay's host snapshot. At activation, the relay must still have the backlog end that the guest acknowledged. Two weakened configurations omit the evidence check or accept a superseded backlog end; a separate unmodified configuration must reach a guest ready under the new host after cleanup. This last trace demonstrates a possible recovery, not eventual recovery. See §H for reproduction.

`RepeatedResume.tla` starts after handoff and permits two replacement sockets, identical nonempty backlog ends and delayed completions or ACKs. The safe witness reaches ordinary work after the second ACK despite loss of the first. Weakening the socket check or the ACK check produces distinct counterexamples; neither implies that stale traffic was accepted by the implementation. The browser test instead exposed a progress defect: the client retained its old completion ID and rejected a fresh terminator.

| Plan property / failure | Concrete evidence | Limit |
|---|---|---|
| M1.1, M1.2, M1.3, M1.5 | M1 and `OutcomeRecovery` (durable sender generation, first verdict, rollback); engine persistence/restart/CAS test; relay fingerprint and cancellation tests | Two bounded operations, not unlimited replay retention |
| M1.4 | M1 model and relay exact-prefix ACK tests | Resume uses its different whole-replay terminator |
| M2.1–M2.5 | M2 model (enforcing durable `ambiguous` in `Safety` + `DropAmbiguous` mutant); every partial-admission phase expiry/cancel regression; mid-admission disconnect regressions; ambiguous-auth browser engine tests | Signatures abstracted; bootstrap redaction checked concretely, not proved |
| M3.1–M3.5 | M3 and `HistoricalCleanup`; stale sentinel, historical marker, final-close and snapshot tests | Model does not establish global transcript agreement |
| M4.1–M4.8 | M4/composed models; six successor crash-boundary regressions; actual browser boundary interception | Availability requires a willing recoverable coordinator or current new policy |
| Invalid peer membership transition | Engine commit-validation/rollback tests and controller fail-close path | No epoch merge or Byzantine agreement claim |
| Explicit room retirement | Signed-policy shutdown regression; strict state export/import and exact retry; production terminal-screen execution; local IndexedDB failure followed by reload and retry | Concrete serialization and physical erasure are not proved by TLC |

### Execution scope

A candidate list is an ordered sequence, not a set. The issuing endpoint filters its current membership order without re-sorting it; receiving endpoints compare its length and every position to their own projection. The relay scans the signed list for the first currently eligible member. This does not establish that the relay reported reachability honestly. During one attempt series a nomination consumes one previously untried rank; changing connectivity can affect the next offer, but cannot make an attempted rank fresh under the same policy.

The [coordination analysis](https://github.com/slee1996/pillowfort/blob/f82283fc234068b9ebeda0e7c27c1044d8072dc2/verification/README.md) checks eight TLAPS inductive modules (809 obligations under TLAPM `342a744` and native Z3 4.13.3, covering M1–M4, `RepeatedResume`, `ResumeAcrossSuccession`, `ReconnectRace`, and `Coordination`) across arbitrary finite rank and socket bounds. The [source guard check](https://github.com/slee1996/pillowfort/blob/3b98626425187029151659ef7ea681ef7cfcb41c/scripts/check-protocol-guards.mjs) verifies 28 shipped scalar predicates (56 non-vacuity witnesses) plus the ordered first-eligible scan. The [publication-path check](https://github.com/slee1996/pillowfort/blob/3b98626425187029151659ef7ea681ef7cfcb41c/scripts/check-protocol-boundaries.mjs) verifies 36 concrete commit/receipt obligations across `src/room.ts`, `src/participant/secureRoomController.ts`, `src/participant/secureRoomEngine.ts`, and `src/participant/cryptoStateStore.ts`, rejecting 10 in-memory negative controls. A browser database request can succeed before its transaction commits; authority and durable retirement claims rely on the latter. These source checks do not assume that observing a frame proves its peer has committed anything.

## H. Reproduction and measurement interpretation

### H.0 Current release qualification (edition 17 — Post-Quantum MLS `0x0020`)

**Edition 17 post-quantum cutover & verification (`3b986264` / `f82283fc`).** Protocol v4 cleanly cuts over to MLS ciphersuite `0x0020` (decimal `32`, `MLS_128_MLKEM768X25519_CHACHA20POLY1305_SHA384_MLDSA44` via OpenMLS `0.10.0`) with zero classical suite-1 fallback. The [edition 17 verification record](https://github.com/slee1996/pillowfort/blob/main/paper/evidence/qualification-r17/qualification.json) links the green Linux CI runs ([`Release check` `51399945056`](https://github.com/slee1996/pillowfort/actions/runs/51399945056) at `3b986264` and [`Protocol induction` `51402291656`](https://github.com/slee1996/pillowfort/actions/runs/51402291656) at `f82283fc`) with fresh local macOS arm64 verification. Across both platforms, `guards.json` (`69d0444e...`) and `boundaries.json` (`49cca234...`) match byte-for-byte by SHA-256, and `relay-conformance.json` (`bcc1f99d...`) preserves exact transition counts across the PQ suite cutover. The production Workers deployed from `3b986264` are `pillowfort` (`892e4e3d-2ed8-4194-a025-f7068690d4bb`, serving the `1,248,239`-byte PQ WASM artifact `pillowfort_openmls_bg-CF-BCpY8.wasm`, SHA-256 `01875a0f...`) and `pillowfort-mcp` (`03aa0c5b-a6e7-49fc-9f0f-2b8caf2435d5`), with live `200 ok` on `/.well-known/telemetry-health`.

**Measured post-quantum scaling (`pq-measurements.json`).** On the shipped OpenMLS `0.10.0` WASM build (`3b986264`): a KeyPackage is `8,647` B; a padded application message is `3,134` B; a 20-member `Add` commit is `44,096` B; a 20-member `Self-Update` commit is `36,928` B; a 20-member `Welcome` is `3,919` B; a 20-member `RatchetTree` is `106,433` B; a 20-member `AdmissionBundle` is `110,368` B (`43.1%` of the `256 KiB` relay cap); and a 20-member wrapped `MlsSession` snapshot is `434,801` B (`2.6%` of the `16 MiB` snapshot cap). Full 20-member setup plus 190 pairwise commit receptions completed in `3,156 ms`, and `test/openmls-wasm-zeroization.test.ts` confirmed `0` leaked prior-epoch linear-memory windows after a PQ X-Wing `self_update`.

**Stateful relay fuzzer and real-OpenMLS client chaos.** Two deterministic suites run inside `npm run check` (`scripts/run-security-tests.mjs`): `test/relay-conformance-fuzz.test.ts` drives 20 seeded adversarial rooms of 300 transitions each through `verification/relay-conformance.ts` with real FIPS 204 ML-DSA-44 keys (`@noble/post-quantum` 0.8.1; 136,467 assertions), and `test/participant-chaos.test.ts` drives the shipped PQ OpenMLS `0.10.0` WASM `SecureRoomEngine` and `SecureRoomController` through 8 end-to-end fault scenarios (765 assertions). Cumulatively across editions 16 and 17, those chaos tests uncovered eight real implementation defects — including an 8th defect caught during the PQ cutover (hedged ML-DSA-44 signing randomizing `memberBinding.proof` on Welcome-drop reconnect and breaking idempotent `join` retries, fixed via FIPS 204 Section 5.2 deterministic signing `{ extraEntropy: false }`) — all recorded in `Protocol-Verification-Matrix.md` and `Protocol-Verification-Hardening-Report.html`.

**Returning guest & awake control.** Re-verified on Linux CI ([`51399945056`](https://github.com/slee1996/pillowfort/actions/runs/51399945056)) against the full post-quantum `3b986264` runtime alongside the original edition 15 [macOS observations](https://github.com/slee1996/pillowfort/blob/6762a94ff67faafd15338b41128e52a9dd8251e2/paper/evidence/worker-replay-supplement.json). On return after two host transfers and Worker eviction, the offline guest verified both ML-DSA-44 acceptances, recovered the final roster, retained its draft until the matching receipt, and delivered one copy on explicit retry. In the awake control on Linux (`3b986264`), all 10 sampled PQ messages were displayed (`75–187 ms`) with zero succession offers; no machine slept.

**Dependency and RustSec audits.** Locked npm dependencies report **0 vulnerabilities** under `npm audit --package-lock-only --audit-level=moderate` across root, `client/`, and `hosted-mcp/` (including `vite` 6.4.6 for `GHSA-p4f5-76q4-ffq7` and `semver` for `GHSA-rfgr-cjwv-66j6`). On both macOS and Linux CI (`51399945056`), `cargo-audit` 0.22.2 matched **0 vulnerabilities** among the 227 locked packages in `crypto/openmls-wasm/Cargo.lock` against [RustSec database `6c06395c`](https://github.com/RustSec/advisory-db/commit/6c06395c4661f1b5e775137d274fe4a5b7bab578) (2026-12-23, 1,689 advisories), with one informational unmaintained warning (`RUSTSEC-2026-0173` on unreachable optional `proc-macro-error2` 2.0.1 recorded by Cargo for `openmls 0.10.0` weak feature edges, not compiled into WASM) reported transparently with zero suppressions. All 7 native PQ provider tests (`tests/hpke_pq_suite.rs`: CFRG X-Wing draft-06 KAT vector 0, OpenSSL SHAKE256 `DeriveKeyPair`, FIPS 204 ML-DSA-44 cross-impl, and non-`0x0020` fail-closed rejection) pass under pinned Rust 1.94.1 and `wasm-bindgen` 0.2.120.

To reproduce edition 17 from [`3b986264`](https://github.com/slee1996/pillowfort/tree/3b98626425187029151659ef7ea681ef7cfcb41c) (and [`f82283fc`](https://github.com/slee1996/pillowfort/tree/f82283fc234068b9ebeda0e7c27c1044d8072dc2) for TLAPM `342a744`), install the locked dependencies in root, `client`, and `hosted-mcp` plus Playwright Chromium, set `OUT` to a fresh output directory, and run:

```sh
PILLOWFORT_RELAY_CONFORMANCE_REPORT="$OUT/relay-conformance.json" npm run check
npm --prefix hosted-mcp run check
npm audit --package-lock-only --audit-level=moderate
npm --prefix client audit --package-lock-only --audit-level=moderate
npm --prefix hosted-mcp audit --package-lock-only --audit-level=moderate
cargo +1.94.1 test --locked --manifest-path crypto/openmls-wasm/Cargo.toml --test hpke_pq_suite
cargo audit --file crypto/openmls-wasm/Cargo.lock --json
python3 scripts/check-protocol-models.py --jar /path/to/tla2tools.jar --output "$OUT/models"
python3 scripts/check-protocol-proofs.py --tlapm /path/to/tlapm --output "$OUT/induction"
node scripts/check-protocol-guards.mjs "$OUT/guards" /path/to/z3
node scripts/check-protocol-boundaries.mjs "$OUT/boundaries"
node scripts/protocol-workerd-evidence.mjs offline-two-transfers "$OUT/replay"
node scripts/protocol-workerd-evidence.mjs sleep-awake-control "$OUT/awake"
python3 -B test/physical-sleep-observations.py
```

The [hardware procedure](https://github.com/slee1996/pillowfort/blob/299cccf686e97ae0152df2c505a3fbf24457d758/verification/README.md#separating-physical-sleep-from-browser-suspension) still requires a recorded operating-system sleep and full wake for a physical result. The earlier [edition 14 model and runtime qualification](https://github.com/slee1996/pillowfort/blob/protocol-v4-cs1-evidence-2026-11-23-r14/paper/evidence/qualification-r14/qualification.json) (`ccc195d8` / `3e7acb45`), [edition 15 cross-platform record](https://github.com/slee1996/pillowfort/blob/protocol-v4-cs1-evidence-2026-11-24-r15/paper/evidence/qualification-r15/qualification.json) (`02095e0d`), and [paired detector trials](https://github.com/slee1996/pillowfort/blob/protocol-v4-cs1-evidence-2026-11-23-r12/paper/evidence/qualification-r12/premature-succession.json) retain their original measurements and revisions without relabeling. Additional private loopback browser/workerd scenarios (run in CI `Release check`):

```sh
for cut in silent-host-loss silent-host-uplink silent-host-downlink probe-restart idle-retirement idle-retirement-prefix terminal-storage; do
  node scripts/protocol-workerd-evidence.mjs "$cut" "$OUT/$cut" || exit 1
done
for scenario in second-resume succession-during-leave changing-tenures peer-storage full-room lost-guest-keys; do
  bun scripts/protocol-browser-evidence.ts --mode faults --fault "$scenario" --output "$OUT/$scenario" || exit 1
done
```

The idle cuts evict a local Worker immediately after deletion or after its first of two notifications. The lost-keys case erases a local guest database, then uses the real admission flow. No production credential is needed.

The historical transport-only experiment included a forced-close control. The current partition gate fails if an offer does not arrive; it cannot use a forced close to pass. For a healthy-path smoke use `--fault healthy-host`. The edition 10 evidence tag also supplies two local-only cases: `--fault suspended-host` freezes a Chromium page, while `--fault paused-host` verifies a debugger pause on its JavaScript thread. A page that can answer is not a silent host. Never inject a network or storage fault into production.

### H.0.1 Reproducing the premature-succession study

From the [original timing-study source](https://github.com/slee1996/pillowfort/tree/cbd7977df9df29bb6e80baf34a3f32b9f4dc4708), set `PILLOWFORT_QUALIFICATION_ASSETS` to the absolute path of `study-browser` in the replication archive. This selects the exact released browser byte-for-byte; omitting it evaluates the currently built client instead. Do not point the harness at a public deployment.

```sh
PILLOWFORT_QUALIFICATION_ASSETS="$BUNDLE/study-browser" \
  python3 scripts/measure-premature-succession.py "$OUT/offer-study"
PILLOWFORT_RELAY_CONFORMANCE_REPORT="$OUT/relay.json" bun test ./test/secure-relay-v4.test.ts
cargo +1.94.1 test --locked --manifest-path crypto/openmls-wasm/Cargo.toml
```

Each trial requires a host policy naming two eligible guests and a pre-interruption encrypted chat. The clock starts at the first fresh challenge. In the clean-close control the host socket is closed at that point. Time to offer is the first authorization frame at its intended guest; acceptance is the candidate’s signed frame; transfer is checked at a separate peer. Ordinary traffic is the appearance of a newly sent message in the receiving guest’s UI. No system clock is advanced. The longer-wait control extends only the fixture’s last reply deadline; extensions and released timings are run in both orders. For temporary holds the guest accepts only after release. This measures an observed return to ordinary traffic with a fixed consent procedure, not the earliest possible recovery. With continuing absence the guest instead accepts the first visible offer; the original host is still unavailable when the message arrives.

Chromium suspension stops every CDP-listed process of one dedicated host browser with OS signals. The relay, observers, operating system, and network stay awake. A physical sleep test requires a dedicated host laptop, an independent relay and two awake observers. Record OS sleep/wake, actual socket close or continued silence, challenge and offer times, signed consent, and first ordinary receipt. A physical sleep can close a transport immediately; it must not be grouped with application-path buffering. No such hardware result is reported here.

### H.0.2 Earlier release qualification

The [qualification record](https://github.com/slee1996/pillowfort/blob/protocol-v4-cs1-evidence-2026-11-23-r9/paper/evidence/qualification-r9/qualification.json) identifies the application and Worker builds, the independent clients, and the live checks. For that edition’s implementation, check out `8ba7ab7040da0522a02ea0c222801e2a072efa05`. Run `npm ci`, `npm --prefix client ci`, `npm --prefix hosted-mcp ci`, and install Chromium, Firefox and WebKit for the locked Playwright version. Run `npm run check`, `npm --prefix hosted-mcp run check`, then `NODE_ENV=production npm run build`. Use a new output directory. The model runner verifies the TLC JAR digest before execution.

Run `python3 scripts/check-protocol-models.py --jar /path/to/tla2tools.jar --output "$OUT/models"` and `bun verification/app/browsers.ts "$OUT/retoss.json" all retoss`. Install the published `@ontologic/pillowfort-agent@2.1.1` into an isolated directory; set `PKG` to its installed package directory and run `node "$PKG/scripts/agent.mjs" install-browser`. Then run:

```sh
for game in fresh-admission ttt rps koth vote saboteur breakout; do
  node verification/app/game-handoff.ts "$game" "$OUT/$game.json" "$PKG" || exit 1
done
bun verification/app/agents.ts stdio "$OUT/stdio.json" "$PKG/scripts/agent.mjs"
node scripts/protocol-workerd-evidence.mjs persisted-offer "$OUT/persisted-offer"
node scripts/protocol-workerd-evidence.mjs silent-host-loss "$OUT/silent-host-loss"
```

The edition 9 tagged checkout additionally supplies `all-decline`, the isolated `guest-backpressure` browser cut, and opt-in public acceptance commands. No fault injection runs on production. The subsections below identify their own measured source; they are not instructions for checking the current revision.

### H.1 Retained model and recovery executions

```
git clone https://github.com/slee1996/pillowfort.git
cd pillowfort
git checkout --detach 1ba68f2361636ebfd9cd2a9d5509a621a7f1d22b
npm ci
npm --prefix client ci
npx playwright install chromium
npm run check
bun test ./test/secure-game-reducer.test.ts ./test/secure-relay-v4.test.ts ./test/secure-relay-persistence-v4.test.ts ./test/secure-transport-v4.test.ts ./test/application-events-v4.test.ts
bun test ./test/secure-relay-v4.test.ts --test-name-pattern 'persists explicit retirement after a signed succession policy'
curl --fail --location https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar --output /tmp/tla2tools-1.7.4.jar
python3 scripts/check-protocol-models.py --jar /tmp/tla2tools-1.7.4.jar --output /tmp/pillowfort-models
```

Those recovery experiments used three independent browser profiles and the then-current 120-second delay before an offer. They do not measure prompt succession. Each output directory contains its own result and environment. The observer case checks its roster before admitting any replacement-socket replay; receipt of a frame alone is not the assertion.

```sh
for fault in guest-resume-after-succession second-resume former-host-removal; do
  bun scripts/protocol-browser-evidence.ts --mode faults --fault "$fault" --output "/tmp/pillowfort-$fault" || exit 1
done
```

Use Node/Bun versions required by the lockfiles, Java 21 or compatible, the pinned TLC JAR hash enforced by the runner, and Chromium for pinned Playwright 1.65.0. The source archive omits the earlier `paper/` publication subtree, not runtime or test inputs. Cloning the pinned commit includes that subtree; explicit `./test/...` selection keeps archived source copies out of test discovery.

### H.2 Retained light-load latency and browser-fault records

The latency samples and four browser-fault executions are retained from `10fe8f8b490c9e890d5a642bc25568e985c2fe8a`; neither is presented as a new measurement of this revision. From the clone above, reproduce that earlier environment separately:

```
git worktree add ../pillowfort-latency-10fe8f8b490c 10fe8f8b490c9e890d5a642bc25568e985c2fe8a
cd ../pillowfort-latency-10fe8f8b490c
npm ci
npm --prefix client ci
npm run build
bun scripts/protocol-browser-evidence.ts --mode benchmark --output /tmp/pillowfort-light-load
bun scripts/protocol-browser-evidence.ts --mode faults --output /tmp/pillowfort-browser-faults
```

Latency runs submit one message at a time, then wait 500 ms after completed delivery. That quiet interval is outside the latency sample and is not a production protocol delay. Samples include grant exchange, persistence, MLS, host preview, queueing and recipient DOM application. The delayed-host profile adds 100 ms before each host preview. These local, shared-hardware runs characterize light-load latency, not throughput capacity, WAN behavior or mobile performance. Original raw paced-rate fields remain in the retained JSON for provenance; the paper does not report them as capacity evidence.

Quantiles use nearest-rank selection: sort the 20 samples and select index `ceil(p*n)-1`. The raw report's `medianMs` is that p50 estimate, not the average of the central pair. Retain the full sample arrays when comparing estimators.

### H.3 Immediate offers

Check out `0df3215d98139861831c6e3f68eb0b0997c584ad` in the clone, install the locked dependencies as above, and run:

```sh
bun test ./test/secure-relay-v4.test.ts
npm run build
bun scripts/protocol-browser-evidence.ts --mode faults --fault prompt-host-succession --output /tmp/pillowfort-offer
```

The relay tests distinguish immediate offers from the 120-second no-recipient recovery window. The browser check closes the host, observes the first offer, declines it, accepts the next offer, and exchanges encrypted chat. Its duration is one observation, not a deadline for detecting a broken connection. The [local result](https://github.com/slee1996/pillowfort/blob/protocol-v4-cs1-evidence-2026-11-22-r8/paper/evidence/prompt-succession-r7/local/browser-results.json) and the [production result](https://github.com/slee1996/pillowfort/blob/protocol-v4-cs1-evidence-2026-11-22-r8/paper/evidence/prompt-succession-r7/production/browser-results.json) record the environment and signed choices. To reconstruct this revision offline, unpack the baseline source archive and run `git apply` with `sources/prompt-succession-0df3215d9813.patch` from the bundle.

### H.4 Earlier qualification: reconnect, eviction and silent transport failure

Check out `f03fa147f79847dda5dac5b0a8ed37c8d040cee5`. Install the three locked workspaces (`npm ci`, `npm --prefix client ci`, `npm --prefix hosted-mcp ci`) and the pinned Playwright Chromium. Use the SHA-checked TLC JAR from H.1. The [qualification record](https://github.com/slee1996/pillowfort/blob/protocol-v4-cs1-evidence-2026-11-22-r8/paper/evidence/qualification-r8/qualification.json) links the logs, environment and limits.

```sh
npm run check
npm --prefix hosted-mcp run check
python3 scripts/check-protocol-models.py --jar /tmp/tla2tools-1.7.4.jar --output /tmp/pf-models
bun scripts/protocol-browser-evidence.ts --mode faults --output /tmp/pf-browsers
node scripts/protocol-workerd-evidence.mjs persisted-offer /tmp/pf-eviction
node scripts/protocol-workerd-evidence.mjs silent-host-loss /tmp/pf-silent
```

The eviction fixture interrupts the first effect dispatch **after** the production room transaction. Miniflare evicts the real local Durable Object with both guest sockets hibernated; a different instance handles the durable alarm. The restored offer retains the original policy, candidate, authorization, and absolute deadline. Replayed receipts may repeat, but a repeated signed acceptance neither republishes the action nor adds a removal. The separate planned-transfer run keeps the former host admitted and then exercises loss of the *next* host under its own policy.

The silent-path fixture discards bytes in both directions without forwarding a WebSocket close, FIN, or reset at onset. Its two TCP legs acknowledge locally: this is application-path isolation, not an IP-level outage on a carrier network. A forced close after the observation window is a separate positive control. No destructive failure was induced in production.

## I. Related designs

The comparison concerns mechanisms, not measured performance or cryptographic superiority.

| Design | Relevant mechanism | Distinction from Pillowfort |
|---|---|---|
| [MLS architecture, RFC 9750](https://www.rfc-editor.org/rfc/rfc9750.html), §§5.2–5.3, 6.4–6.6 | Delivery-service consistency, application access control, invalid commits, state-loss recovery | These responsibilities are already recognized by MLS; Pillowfort specifies a particular room coordinator and persist-before-effect composition |
| [Matrix Megolm, v1.19](https://spec.matrix.org/v1.19/olm-megolm/megolm/) | Per-sender outbound ratchets, session-key distribution, application replay tracking | Different cryptographic/state organization; not an MLS epoch or Pillowfort coordinator benchmark baseline |
| [Signal private group system](https://signal.org/blog/signal-private-group-system/) | Server-canonicalized encrypted group state with privacy-preserving authorization proofs | Different metadata/privacy goals; Pillowfort's relay observes device/membership coordination metadata and uses explicit admitted-host authority |

# Pillowfort secure room protocol v4

Status: implemented security contract.

Protocol-v4 rooms are intentionally incompatible with protocol v1-v3 rooms and
must be recreated. This document describes the current browser, relay, Durable
Object, and OpenMLS WASM implementation. It is a security design record, not a
claim that the system is invulnerable.

The consent-based succession compatibility profile is `pf-v4-cs1`. This is a
specification revision label, not an in-band negotiation field. Matching
transport version `4` alone does not imply support for its new strict event and
sidecar schemas. See [the technical appendix](PROTOCOL_V4_TECHNICAL_APPENDIX.md)
for the compatibility boundary, exact fields, transition tables, successor-crash
outcomes, and relay liveness trust assumption.

## Security goals

Protocol v4 uses MLS 1.0 (RFC 9420) with post-quantum ciphersuite `0x0020`
(decimal `32`, `MLS_128_MLKEM768X25519_CHACHA20POLY1305_SHA384_MLDSA44` from
`draft-ietf-mls-pq-ciphersuites` via OpenMLS `0.10.0`): hybrid X-Wing
(`ML-KEM-768 + X25519`) KEM, 256-bit `ChaCha20-Poly1305` AEAD, `SHA-384` /
`HKDF-SHA384`, and FIPS 204 `ML-DSA-44` signatures. Each browser device has its
own MLS signing and hybrid PQ HPKE identity. The implementation is designed to
provide:

- authenticated, per-device group membership with explicit Add, Remove, and
  Update commits;
- forward secrecy after obsolete generations and epochs have been erased;
- post-compromise recovery under RFC 9420's affected-member update/removal and continuing-access assumptions;
- end-to-end protection for member profiles, presence detail, chat, typing,
  drawings, themes, pillow tosses, host transfer, room close, queues, votes,
  RPS, tic-tac-toe, Saboteur, King of the Hill, and application snapshots;
- device-signed application events and deterministic state reducers;
- crash-safe, cross-tab replay and cryptographic state persistence;
- fail-closed membership, ordering, reconnect, and delivery state machines.

MLS does not hide transport metadata, make an authorized participant unable to
copy plaintext, protect a compromised browser, or make a malicious relay
available. Those boundaries are listed explicitly below.

## Identifiers and bounds

`roomInstance`, `deviceId`, and `messageId` are independent 128-bit random
values encoded as canonical unpadded base64url. A free transport room ID is
`f-` followed by ten lowercase RFC 4648 base32 symbols (50 random bits); the
whole `f-` namespace is reserved for generated rooms. A paid custom code is
4–10 characters and setup requires a live entitlement bound to that exact code
and redemption session.

The protocol accepts only version 4, post-quantum ciphersuite 32 (`0x0020`),
OpenMLS 0.10.0, KeyPackages and MLS wire messages of at most 128 KiB, ratchet
trees and opaque relay payloads (including Welcome + ratchet-tree admission
bundles) of at most 256 KiB, and complete WebSocket frames of at most 384 KiB
(per-device relay backlog capped at 512 KiB; persisted relay state capped at
8 MiB; wrapped client MLS snapshot capped at 16 MiB). Identifiers and base64url
values are strictly canonical. Unknown fields, wrong versions or suites
(including classical suite 1), malformed encodings, mismatched room instances,
duplicate identifiers, invalid routes, and oversized values fail closed.

WebSocket upgrade URLs accept exactly one `room` and one `protocol=4` query
parameter. Duplicate or unknown parameters—including secret/password-looking
keys—are rejected at the local edge, production edge, and Durable Object
boundary before room routing or upgrade.

Cloudflare automatic invocation logs are disabled and the WebSocket edge/room
path emits no custom console logs, preventing accepted room IDs or rejected
secret-looking query values from being persisted through application logging.
The hosting provider still necessarily processes request URLs and an authorized
real-time trace can expose them. Clients never place credentials in HTTP URL
paths or queries; query rejection is defense in depth, not transport secrecy.
Human invitation links carry the credential only in a URL fragment, which is
not part of the HTTP request. See the invitation-link lifecycle below.

Authenticated traffic has independent five-second budgets: 100 raw frames per
socket, 256 raw frames across the room, and 30 client-initiated operations per
socket. Only an `order-request` consumes the operation budget because every
mutation-bearing MLS/application frame is causally preceded by one. Required
delivery ACKs, host decisions, admission controls, and granted relay frames
still consume the raw budgets, but are not charged a second time as initiated
operations. On authenticated rate-limit closure the participant waits out the five-second window and uses ordinary same-device recovery; it does not discard a pending ciphertext or start a new identity. In Saboteur, first-party participants submit automatic commitments and reveals in the signed roster order to avoid competing for the same grant. This scheduling choice is not a validity constraint on other implementations.

Drawing producers have a bounded ordered queue of 32 pending batches, each at
most 128 points, plus the existing single in-flight batch. Separate stroke starts
and color changes are not collapsed. Long batches preserve continuation endpoints
when split. Producer saturation returns rejection before changing the accepted
queue; membership cancellation and delivery errors are surfaced to the client.
The existing 250ms submission interval and encrypted grant ordering remain.

The sketchpad rasterizes only applied events onto a fixed 1200×800 logical paper,
with independent path state per sender. A local pointer preview is not exported
or treated as shared ink. PNG export contains only that participant's received
paper. Neither the renderer nor its export changes the live-only/no-pre-join
history boundary, and the drawing wire format remains unchanged.

The first-party client defaults to a 26-character generated password: `pf3_`
plus the canonical unpadded base64url encoding of 16 CSPRNG bytes (22 suffix
characters, with the final character one of `A`, `Q`, `g`, or `w`). This has
128 bits of random entropy, not the 256 bits of the previous generated default.
Existing canonical `pf2_` passwords (32 bytes encoded as 43 unpadded base64url
characters after the prefix) remain accepted for invitations and recovery.

A host may instead explicitly choose a custom password of 6–64 Unicode scalar
values. Custom input is NFC-normalized; leading/trailing whitespace,
control/default-ignorable/line-separator characters, lone surrogates, oversized
UTF-8 encodings, and noncharacters/non-ASCII separators are rejected. Both
`pf2_` and `pf3_` are reserved namespaces: malformed values are rejected rather
than treated as custom passwords. Custom-entry mode rejects even canonical
values in either namespace so a hand-authored low-entropy string cannot
masquerade as the generated option. New-room creation additionally rejects
common, repeated, sequential, low-diversity, and room/name-derived choices.
That strength policy is intentionally not applied while joining or deriving an
existing room: changing a future creation blocklist must not lock out an
already-compatible room.

Before a new `pf3_` password or custom password reaches MLS, invitation
authentication, or durable state, the browser derives a 32-byte canonical
`pf2_` protocol secret using PBKDF2-HMAC-SHA-256 with 600,000 iterations. The
salt remains a canonical JSON tuple containing
`pillowfort:custom-room-secret:v1`, the pinned KDF identifier, room ID, and
random 128-bit room instance. The output remains 32 bytes regardless of the
generated password's 16-byte random input; a 256-bit derived key width does
not increase its 128-bit input entropy. The KDF domain, identifier, salt
construction, and custom-password output are unchanged.

Existing canonical `pf2_` secrets pass through byte-for-byte unchanged,
preserving old invitation and recovery identity, but still execute and wipe
one equivalent 32-byte PBKDF2 result so challenge timing does not reveal which
credential mode the host selected. Temporary byte arrays are wiped in each
path. Raw `pf3_` passwords never reach MLS or the encrypted state store, whose
canonical `pf2_` key-format validation and key width remain unchanged.
The user-facing password remains only in the mounted UI so an invite can
reproduce it; the protocol and encrypted state use the resolved canonical
secret. A non-secret, tab-scoped recovery pointer (mode, room ID, display name,
and exact room instance) survives reload, but recovery still requires
re-entering the exact copied password.

The resolved invitation secret is not an MLS group key and cannot decrypt MLS
traffic. A second, domain-separated PBKDF2-HMAC-SHA-256 derivation with 600,000
iterations produces a 32-byte seed that derives the FIPS 204 ML-DSA-44
invitation-authentication keypair (`pbkdf2-sha256-600k-mldsa44-v4`, 1,312-byte
public key, 2,420-byte signature). Signing uses FIPS 204 Section 5.2
deterministic mode (`rnd = 0^32`) so idempotent setup/join retries reproduce
exact `memberBinding` frame digests across disconnects and cold restarts without
caching secret material. The relay stores only the invitation public key, not
the invitation secret or private key.

Custom passwords are a deliberate usability compromise, not equivalent to the
generated 128-bit default. The invitation public key and a stolen local wrapped
state are offline guess oracles. PBKDF2 raises the cost of each guess but cannot
add entropy to a short or common phrase, so the UI recommends at least 16
characters or four unrelated words and warns against password reuse. Explicit
host approval of each device remains independently required.

### Single-link invitation lifecycle

The sharing UI emits an absolute same-origin `/<room>#invite=<encoded-secret>`
link. Its fragment carries the existing generated, custom, or legacy credential;
it is not a new authentication scheme or a lower-entropy password.

Before rendering or agent bootstrap, the client captures the fragment into
temporary module memory and removes it with `history.replaceState`. Malformed
invitation fragments are scrubbed and rejected. A failed scrub must not retain
or use the credential. The strict parser rejects other origins, query parameters,
duplicate or unknown fragment fields, malformed encoding, and invalid room IDs.
No invitation password is added to localStorage or sessionStorage.

The guest explicitly submits Join; link navigation alone does not authenticate
or approve a device. Host approval and the exact cryptographic device binding
remain mandatory. Comparing displayed fingerprints over another trusted channel
is an optional extra identity check, not a prerequisite for approval.
Existing secure recovery takes precedence over a link for a different room.
Fragments are not sent in HTTP requests or referrers, but the full original link
is visible to recipients, sharing providers, clipboard managers and privileged
browser extensions. Scrubbing cannot erase prior copies. A saved link must be
protected like its password; use separate-channel manual sharing when appropriate.

## Setup, admission, and resume are different protocols

### Setup and join

Setup and join authenticate the invitation and introduce new MLS key material.
They carry:

- a `SecureMemberHelloV4` with the exact protocol, suite, room instance,
  device ID, and one single-use MLS KeyPackage;
- the device's 1,312-byte FIPS 204 ML-DSA-44 MLS credential public key; and
- an invitation-signed `RoomInvitationMemberBindingV4`.

The member binding is a long-lived admission authorization, separate from the
one-use socket challenge. Its signature covers the mode (`founder` or
`admission`), room ID, room instance, device ID, admission ID, device signature
key, and SHA-256 digest of the exact KeyPackage. A relay or network attacker
therefore cannot substitute a device key, KeyPackage, room instance, or
admission identifier while retaining a valid binding.

The setup/join socket proof separately signs a domain-separated challenge
transcript that includes the mode, room, room instance, device, connection,
request, challenge, and device public key. Challenges are random, expire, and
are consumed by the authentication attempt. Setup establishes the room's
invitation public key; later join attempts must verify under that stored key.

After a handoff, an admitted member can export a new private link. Its fragment adds `host=<roomInstance>.<deviceId>.<signaturePublicKeyDigest>` (canonical unpadded base64url; 16, 16 and 48 bytes — 110 characters total), where `<signaturePublicKeyDigest>` is `SHA-384("pillowfort:secure-host-pin:v4\0" || signaturePublicKeyBytes)`, keeping invitation URLs compact while providing 192-bit post-quantum collision resistance over the 1,312-byte ML-DSA-44 public key. The sharer reads the current host from settled signed room state and its credential from the MLS roster. Without this field a new join trusts only the invitation-authorized founder. With it the joiner retains the exact pin with its encrypted KeyPackage, still verifies the founder binding, and checks the pinned device and SHA-384 key digest against the Welcome roster and signed bootstrap sender. It never learns its trust anchor from the relay. The optional `join.expectedHostId` lets the relay refuse an obsolete link before Add (`invitation-host-changed`); it is a routing guard, not proof of authority. An existing admitted device resumes with its own identity, not a new invitation.

The founder becomes the first active member. A later join follows this exact
admission sequence:

1. The relay authenticates the invitation proof and stores the pending Hello,
   credential key, and member binding.
2. The host independently verifies the invitation signature, KeyPackage
   digest, device key, room instance, and OpenMLS credential fingerprint.
3. The UI asks the host to approve or reject that exact pending device. No MLS
   Add occurs before explicit approval.
4. On approval, the host obtains the next causal-order grant, performs one MLS
   Add, and durably persists the resulting state and outbound commit before
   transmitting it.
5. Existing members process the commit. Only the admitted device receives the
   matching Welcome and ratchet tree bundle.
6. The joiner persists its joined MLS state, processes a history-redacted
   bootstrap snapshot, and sends a device-signed profile proof.
7. The host validates the proof against the new MLS roster credential and asks
   the relay to activate that exact admission. Only then does the relay mark
   the device active.

Pending admissions cannot send normal group traffic or use the active-member
resume protocol. Expired, rejected, or inconsistent admissions are cancelled
and require a fresh admission.

The host allows 180 seconds for explicit approval after receiving a valid
KeyPackage. The relay admission deadline is 185 seconds from accepting the join,
retaining a five-second completion margin under timely delivery; network delays
can reduce that margin. Order and commit approval grants retain their separate
short deadlines. Participant observations and admission attention expose the
host-local `expiresAt` deadline, not a relay authorization. Existing persisted
admissions retain their original deadline rather than being extended on reload.


### Resume

Resume proves possession of the already-active device credential; it does not
carry a Hello or KeyPackage and cannot replace either MLS or credential
material. The client first restores its durable local state. The relay then
issues a random challenge and the device signs a domain-separated transcript
binding version, suite, room ID, room instance, device ID, connection ID,
request ID, and challenge. The relay verifies this proof with the credential
key stored for that active device.

A device still awaiting admission cannot resume. An already admitted device whose
previous connection stopped during replay can restart replay with the same credential;
it cannot send ordinary traffic until it receives its new completion acknowledgment.
A missing, retired, or `requiresFreshAdmission` device needs fresh admission with a
never-before-used KeyPackage and a new invitation-signed binding.

## Relay-visible and encrypted data

An MLS wire message is carried in a bounded `SecureRelayEnvelopeV4`:

```text
{
  v: 4,
  suite: 32,
  roomInstance: base64url(16 bytes),
  messageId: base64url(16 bytes),
  route: "host" | "group" | "device",
  to?: base64url(16 bytes),
  payload: base64url(one complete MLS wire message)
}
```

`to` is required only for device routing. The surrounding relay frame exposes
a coarse `relayKind`, such as commit, Welcome, bootstrap, join proof,
application, or host-transfer acceptance. The relay also sees routing IDs,
destination class, connection lifecycle, timing, count, and padded ciphertext
length. It does not see ordinary application-event subtypes or plaintext.
The only `authorityEvent` sidecars are device-signed host-succession policies
and succession acceptances. They reveal authorization metadata and candidate
device IDs, not display names, messages, drawings, or game state.

OpenMLS application plaintext is padded in 1 KiB blocks. Padding reduces
fine-grained length leakage but does not conceal timing, count, routing, or
large size classes.

## Signed application log

One strict, versioned application-event union carries all protected product and
game semantics. Each event includes a random event ID, the room instance,
sender device ID, per-device monotonic sequence, relay-assigned logical order,
content, and a 2,420-byte FIPS 204 ML-DSA-44 signature made by the 1,312-byte
public key in that device's MLS credential. Verification enforces canonical
key and signature byte lengths and rejects non-canonical encodings before
running ML-DSA-44 verification.

Recipients reject non-canonical values, unknown keys, invalid signatures,
duplicate event IDs, sequence regression, logical-order mismatch, non-members,
wrong room instances, and reducer-precondition failures. Snapshots are bounded
and recursively validated. A new member's bootstrap snapshot excludes chat and
drawing history from before admission; it includes only the state required to
join the current room epoch and application state.

Game reducers are deterministic. RPS and Saboteur randomness use
commit-then-reveal contributions so one participant cannot choose a value
after learning another participant's committed value. This prevents
post-commit unilateral bias; it does not prevent a participant from refusing
to reveal and stalling the game.

## Causal ordering and host decisions

The relay issues at most one current logical-order grant. A grant is bound in
durable relay state to its request, random token, device, connection, order,
and expiration. The corresponding device-signed event also commits to the
logical order. A stale, expired, rebound, parallel, or out-of-order use fails.

An ordinary non-host grant also waits until the current host is connected and
has acknowledged its prior delivery backlog. The queued request retains its
exact ID while waiting; a host delivery ACK or resume completion releases it.
Otherwise a faster guest can consume a new grant before the host ACK arrives
and hit `recipient-unavailable` despite a healthy room. The exact preauthorized
succession response is exempt because its old host is intentionally offline.

For a non-host application event or commit, the relay holds the opaque MLS
frame and sends it to the current host for preview. The host decrypts and
validates it in an isolated engine copy, then approves or rejects the exact
pending frame. The relay learns the decision, not the plaintext. This does not
make the host a neutral party: the host is an authorized participant and can
misuse its approval authority or disclose plaintext it is entitled to read.

Delivery has a durable result path:

1. The sender performs its MLS/application transition and persists the new
   state, rollback state, causal grant context, and outbox entry before send.
2. The relay validates the exact current grant and persists the pending or
   accepted operation before emitting delivery effects.
3. The relay queues the acceptance/rejection result in the sender's durable
   backlog.
4. The sender durably acknowledges the accepted local transition, or durably
   restores the rollback state on rejection.
5. Only after that local transaction succeeds does the sender send the exact
   delivery ACK and continue with dependent work.

The same persist-before-ACK rule applies to inbound MLS transitions,
application results, commit results, admission results, and host-transfer
authorization. A crash may cause an idempotent replay; it must not turn a
durable success into a silent rollback or skip a causal dependency.

If a delivery, admission, or removal barrier blocks an `order-request`, the
relay persists an exact `order-cancelled` result bound to its request ID and
reason. The same request deterministically replays that result. A generic
error is insufficient because it cannot release the client's matching durable
grant intent and would leave later work permanently blocked.

## Exact resume protocol

Every successful active-device resume enters a persisted replay phase, even
when its backlog is empty. The order is authoritative:

1. The relay marks the member pending with phase `replaying-backlog` and binds
   the phase to the resume request ID.
2. It replays the device's durable backlog in original chronology. A historical
   removal marker is inserted before the associated Remove commit.
3. The client authenticates and durably persists each replayed entry. It does
   not send ordinary `delivery-ack` frames during replay.
4. The relay sends one authoritative `room-state-snapshot` covering relay
   membership, host authority, admissions, removals, and transfer state.
5. The relay sends `backlog-end`. Its `lastMessageId` is the final backlog
   message ID, or the resume request ID as the empty-backlog sentinel.
6. The client refuses the terminator unless it has reconciled the snapshot with
   its MLS roster and signed application state. It then sends `resume-complete`
   bound to the exact terminator.
7. The relay compares that terminator with the **current** backlog end before
   activating the member. If a handoff appended a delivery after replay began,
   the old terminator no longer matches. The client resumes ordinary work only
   after the relay acknowledges its exact `resume-complete` request.

An ACK can remove only the exact front of the persisted backlog. A snapshot
cannot authorize a relay-only member, silently retire an MLS member without a
matching removal marker, or change signed host authority.

Losing all device keys is not a resume. A guest must use a fresh device key and KeyPackage and receive a new approval. If the old profile still holds the requested name, the guest signs a distinct name in its join proof (the first free numeric suffix, case-insensitive, within 24 Unicode scalar values). The guest sees its accepted name; mentions use that name. Neither the name nor the invitation restores the old device or its chat history.

Browser `message` and `close` events share the same serialized controller
queue. A close observed immediately after a message is reconciled only after
all earlier received encrypted frames have been authenticated and durably
applied, so a final self-removal commit or room-retirement notice cannot be
discarded as stale merely because the transport closed.

## Membership barriers and historical markers

Admission, removal, and host transfer are causal barriers. While an admission
is incomplete, only its exact Welcome, bootstrap, and join-proof sequence may
advance. While a removal is pending, only the host's exact Remove commit for
the bound `(deviceId, admissionCommitMessageId)` may advance, except for an
exact, preauthorized automatic host succession needed to restore that host.
Normal grants, queued operations, conflicting commits, pending admissions, and
manual transfers are cancelled or blocked as required by the barrier. The relay
delivers the signed join proof to other members only after committing the
host’s exact `activate` operation. A receiver authenticates that group proof
(or an exact previously stored delivery digest) and clears only its matching
admission/device barrier **before** acknowledging the proof. A proof preview is
not group delivery. A returning peer can therefore replay a committed admission
and following traffic without the ephemeral activation broadcast; a snapshot
alone cannot substitute for the proof.

If an admitted device disappears before finishing or an expired/disconnected
member still exists in the MLS roster, the relay persists a FIFO historical
removal marker. That marker survives disconnects, resume, replay, and retired
member tombstone pruning. The client rejects attempts to rebind a marker to a
different device or admission. Backlog and provenance references keep their
required replay/tombstone records alive until the dependent operation is
resolved.

Every admitted KeyPackage digest is retained for the bounded room lifetime and
can never be reused. The ledger is capped at 276 entries (20 live/member slots
plus 256 retired tombstones) and fails closed at the cap. Reaching it requires
recreating the ephemeral room; see the availability boundary below.

For terminal room teardown, the relay clears every stored connection ID and
the prior host's succession policy before persisting the retired state. A
delegation cannot survive removal of its authorizing host; retaining it would
make the terminal snapshot invalid and prevent durable shutdown. It then sends the content-free
`room-retired` notice only to sockets that are still attached, authenticated as
protocol v4, and bound to a device in the retired membership snapshot. This
preserves persist-before-notify ordering without broadening the terminal
broadcast to an unknown or unauthenticated socket.

When an idle room has connected members, the Worker commits deletion and a retry alarm in one transaction. The only delivery data retained are the original authenticated connection/device pairs. On wake it attempts the content-free `room-retired` notice only on sockets still bound to those pairs, then clears the record and retry alarm. A restart during fan-out may repeat a send. A send is not a receipt; offline, replaced or unreachable sockets are not promised notification.

## Host transfer and consent-based succession

A manual pillow toss uses the existing signed offer, relay-bound authorization,
target acceptance, and automatic validation by the current host. The previous
host remains an admitted member unless it subsequently leaves or is removed.
The target exposes Catch or Duck only after it has applied the signed offer and
persisted the matching relay authorization. Receiving either in isolation is
not an actionable choice; acknowledging the authorization does not accept it.

The controller also maintains a signed `host-succession-policy` application
event. Its device IDs must equal the current admitted member order, excluding
the current host and members awaiting removal. The host publishes it
automatically after membership or host changes. Reconnection does not change
that order; a fresh admission is a new position. This is internal protocol
state: no succession queue, rank, or setting is added to the UI.

When the relay observes the owning host socket close, it immediately offers the
role to the earliest connected, active member eligible under the signed policy.
The disconnect transition fences the former host from resuming and persists the
room- and policy-bound 30-second offer before delivery. There is no pre-offer
timer. A close from a replaced socket cannot start succession.

If another device is connected and the host authenticated with the optional
outer field `hostProbe:true`, the relay also checks the bidirectional application
path. After ten seconds it persists a fresh 16-byte nonce and sends
`{kind:"secure-server",v:4,suite:32,type:"host-path-probe",nonce}`. With no
matching reply after five seconds it resends the same challenge; after ten
more seconds without a reply it applies the ordinary disconnect transition to
that exact host connection. A normal socket close takes effect immediately.
Only `{kind:"host-path-reply",nonce}` on the current authenticated host socket
before final expiry renews the watch. Ordinary traffic, stale replies, and
another device cannot renew it. A replacement host starts a fresh watch.

Each interval starts when its alarm runs. Twenty-five seconds is the nominal
interval from a successful check to suspicion, not a WAN deadline or proof of
host failure. A suspended but connected host may lose the role. A solitary
host and a client that omits `hostProbe` get no application probes. The Worker
stores the watch and next alarm atomically before sending; a restart preserves
the outstanding nonce. These controls carry no room content, require no MLS
order or model turn, and do not renew room inactivity or hosted identity.
Deploy the new relay before clients that send the optional field: older
strict parsers need not accept it.

Only when there is no eligible recipient does the absent host retain its
120-second recovery window. If an authorized member finishes authenticated
resume first, that transition starts the offer without waiting for the deadline.
If the host resumes first, it keeps the role. If neither happens before expiry,
the room retires. Ordinary guests retain their 120-second recovery window.
Once offers start, refusal or expiry advances to the next eligible member;
exhaustion closes the room without a second grace. A pending admission is not
an authorization. Selection skips removal-bound devices; attempts are durable.

The Durable Object commits a one-shot delivery check with each new automatic
offer. Normal delivery is immediate. If the current target socket
still has the authorization unacknowledged after four seconds, the Worker
closes that socket so the participant can authenticate again and replay its
whole ordered backlog. The alarm does not select a target, generate a second
authorization, extend the original 30 seconds, or imply acceptance. After an
order cancellation, a participant waits for new relay progress before retrying
blocked work; a refusal must not make the member exhaust its own rate limit.

The target persists the exact authorization before acknowledging delivery.
Acknowledging delivery does not accept the host role. The participant is shown
the existing catch-or-duck choice; an agent must explicitly invoke its host
acceptance or refusal tool under the caller's policy. Only that action signs
and encrypts a `host-succession` response with `action: "accept"` or
`action: "reject"`. There is no automatic acceptance.

The relay verifies the signing credential, policy, candidate, authorization,
current connection, grant, and logical order. This response does not require
the disconnected host's preview. Recipients independently authenticate the MLS
sender and signed response against their current signed policy. A refusal
consumes only that candidate's authorization; it does not change the host or
remove the refusing member. The next eligible member receives a fresh offer.

On acceptance, the relay commits the new authority and consumes the authorization before
dependent delivery effects. Delivery overflow cannot revoke an already
accepted transfer. The former host is retired, and the successor completes
the exact MLS Remove through the normal historical-removal barrier. Retirement
completion emits the lifecycle notification even if the old host was already
retired, so replayed markers cannot strand either participant's action queue.
The successor then publishes a new policy for its own host tenure.

Both the policy and outstanding offer survive relay persistence; exact client
controls and outbox entries survive browser recovery. A resumed snapshot cannot
rebind an acceptance to a different candidate, capability, or policy. Earlier
policies cease to authorize succession after authority changes. If no current
signed policy has an eligible candidate, or every member refuses or leaves an
offer unanswered, the fort collapses: the room retires and all live connections
close. No member is promoted without explicit acceptance.

This is preauthorized succession under a single relay, not quorum-based
consensus. The relay determines connectivity, eligibility, and deadlines; an
endpoint cannot independently prove that another device is offline. A malicious
relay may misrepresent liveness or deny progress, but cannot forge the host's
delegation or an admitted successor's signature.

## Durable client state

Each room/device has one revisioned IndexedDB record protected by a live
per-room Web Lock. New opaque records use a domain-separated SHA-256 key bound
to both the room instance and resolved canonical credential. Thus an abandoned
wrong-password attempt cannot shadow the correct credential's durable state;
the Web Lock remains room-scoped so two credentials cannot mutate the room
concurrently. A successfully decrypted legacy room-only record is moved to its
credential-scoped key with one strict, atomic IndexedDB transaction. Failed
decryption never moves or deletes legacy state. Secret-bearing state remains an
opaque blob, while non-secret record metadata exposes its hashed room scope and
`provisional`/`authentication-ambiguous`/`established` lifecycle. Immediately
before an authentication frame is sent, the browser atomically advances the
record to `authentication-ambiguous`; a reload therefore cannot mistake a
possibly committed identity for an unsent artifact. A bounded metadata
registry tracks at most four unresolved identities per room and sixteen per
origin. Definitive rejection erases only an artifact proven unsent or created
by that exact rejected attempt. UI cancellation erases only before
transmission; ambiguous or accepted-pending attempts remain locked to exact
recovery. Saturation fails closed rather than evicting a possibly
relay-accepted identity. The adapter
performs compare-and-swap writes with strict durability. The blob contains:

- the MLS snapshot and application snapshot;
- local event sequence, current epoch, replay markers, and processed delivery
  IDs;
- pending commit/application/admission outbox entries and causal grants;
- pending relay controls and admission/removal/host-transfer state;
- commit and application rollback states; and
- retained secrets required to finish an already-durable pending commit.

Before storage, the complete durable state is wrapped with AES-256-GCM. A
room-bound, versioned HKDF-SHA-256 derivation from the resolved canonical room
secret and a fresh 32-byte salt produces the wrapping key; a fresh 12-byte nonce
is used and the canonical wrapper header is authenticated as AAD. The embedded raw MLS
snapshot has its own room-bound authenticated wrapper. Parsers require exact
version, suite, room, instance, canonical JSON, and cross-state invariants.

For every MLS mutation, the engine validates the result, persists the wrapped
state by revision, and zeroes temporary transition buffers before returning
the wire message. If persistence fails or the Web Lock is lost, it restores the
last authoritative state or retires the unusable session and fails closed.
Erasing a local room deletes the opaque state but retains replay tombstones
needed to reject stale reuse.

The browser adapters keep explicit references to their own raw MLS snapshot,
serialized durable-state plaintext, room-secret KDF input, salt, nonce, and
derivation-info buffers until each awaited WebCrypto operation settles. Their
`finally` paths then wipe those mutable buffers. This prevents a helper-created
plaintext copy from becoming unreachable before it can be erased; it cannot
wipe the caller's immutable JavaScript room-secret string, a `CryptoKey`'s
engine-private representation, or copies made inside WebCrypto, the browser,
the OS, or storage hardware.

AES wrapping protects secret state at rest against an IndexedDB-only
disclosure. The disclosure can still correlate hashed record scopes and learn
unresolved-versus-established lifecycle metadata. AES wrapping does not
protect against code running in the trusted origin with the room
secret, a compromised browser/OS, physical disk recovery, or rollback of the
entire browser profile.

## Forward secrecy, updates, and key erasure

The OpenMLS group configuration disables past-epoch retention and resumption
PSKs, sets sender-ratchet out-of-order tolerance to zero, and bounds forward
distance. Obsolete state and consumed transition buffers are zeroed. A fresh
update is scheduled after admission, removal, host transfer, successful
resume, and periodically while the room remains active.

Forward secrecy applies only after old key material has actually been erased.
Post-compromise recovery applies only after fresh entropy from an
uncompromised device is committed and the attacker no longer controls an
endpoint. Neither property retroactively removes plaintext, snapshots, or keys
an attacker already copied.

## OpenMLS artifact and memory controls

The repository pins Rust 1.94.1, `wasm-bindgen-cli` 0.2.120, OpenMLS 0.10.0, and
the complete Cargo dependency lockfile. Production builds run with `--locked`
in a fresh target directory with `RUSTFLAGS='--cfg getrandom_backend="wasm_js"'`.
All five vendored OpenMLS/HPKE provider crates (`hpke-rs` 0.8.3,
`hpke-rs-rust-crypto` 0.8.1, `openmls-rust-crypto` 0.7.0,
`openmls-basic-credential` 0.7.0, and `openmls-memory-storage` 0.7.0) are
narrowed strictly to ciphersuite `0x0020` (X-Wing draft-06, HKDF-SHA384,
ChaCha20-Poly1305, SHA-384, ML-DSA-44), with `zeroize` enabled across `x-wing`,
`ml-dsa`, `chacha20poly1305`, and `shake` (and `libcrux`/`fluvio-wasm-timer`
removed; OpenMLS 0.10.0 uses `web-time` 1.1 directly). A checked-in manifest
hashes the toolchain, adapter, vendored patches, generated browser artifacts
(`1,248,239`-byte WASM), and all 39 reviewed source inputs; the build verifies
both the source set and exact artifact set before Vite bundles them.

The local WASM adapter is deliberately narrow. It bounds input, converts
failures to closed errors, copies exported bytes directly into JavaScript-owned
arrays, and zeroes Rust-side temporary buffers. Its custom WASM allocator
scrubs allocations on deallocation and uses allocate/copy/scrub/free for
reallocation. The locally vendored OpenMLS memory-storage fork wipes replaced,
deleted, temporary, and dropped key/value buffers. The fork records its
upstream provenance and checksum.

These controls reduce ordinary linear-memory residue and supply-chain drift.
They are not a guarantee against compiler/runtime copies, malicious JavaScript,
process-memory capture, hardware attacks, or unknown OpenMLS defects.

## Downgrade and migration

- v4 rooms reject v1-v3 frames and ciphertexts.
- Version, suite, and room instance are persisted before setup is acknowledged.
- The relay never translates between protocol generations.
- A missing or mismatched version, suite, room instance, credential, or durable
  state fails closed.
- Existing v1-v3 rooms are invalidated and recreated instead of migrated under
  an ambiguous mixed protocol.

## Residual security and availability boundaries

The following are deliberate, documented limits rather than claims of solved
properties:

1. **Mutable origin and browser endpoint.** An origin that serves malicious
   JavaScript, a hostile extension, or a compromised browser can read plaintext
   and invitation/MLS secrets or alter protocol behavior. TLS, CSP, Trusted
   Types, pinned artifacts, and deployment review reduce exposure but do not
   establish an independently trusted client.
2. **Authorized participants.** Every current MLS member can read group
   plaintext and may copy, screenshot, export, or leak it. E2EE is not DRM.
3. **Relay and network metadata.** The relay and Cloudflare can observe room and
   device routing IDs, coarse relay class, destination class, membership and
   connection lifecycle, IP/network metadata, timing, count, and coarse padded
   size buckets.
4. **Relay liveness and traffic control.** A relay can delay, drop, reorder,
   partition, suppress heartbeats, or deny service. Exact grants and ACKs make
   inconsistency fail closed; they cannot force delivery.
5. **Relay equivocation.** A malicious relay can show different participants
   selectively delivered, internally consistent subsets of a transcript. There
   is no public transparency log, witness, or out-of-band gossip channel.
6. **Host authority.** The current host approves admissions and previews
   ordinary non-host operations. A malicious host can reject or stall legitimate
   work, though it cannot forge another device's signature. Loss of an honest
   host can be recovered through its signed succession policy; absence of an
   eligible authorized successor still prevents progress.
7. **OS, memory, disk, and rollback.** JavaScript and WASM cannot guarantee
   erasure of immutable strings, engine-private `CryptoKey` material, physical
   disk blocks, or copies made by WebCrypto, the OS, runtime, debugger,
   extension, backup, or process-memory capture. Whole-profile rollback is
   detectable only where monotonic client or relay state exposes it.
8. **Captured historical snapshots.** A snapshot captured at time T contains
   the state and keys available at T. Later updates, removal, and zeroization do
   not delete an attacker's copy or make an already compromised endpoint
   trustworthy retroactively.
9. **Commit-reveal withholding.** Commit-reveal prevents choosing after seeing
   another reveal, but a participant can withhold its reveal and stall. Forced
   completion would need an escrowed/trusted randomness beacon, penalties, or a
   different multiparty protocol.
10. **Saboteur role visibility.** `saboteurDeviceId` is part of shared MLS group
    application state. Any authorized participant can inspect it with developer
    tools. A genuinely private role requires pairwise dealer encryption, MPC,
    or a trusted dealer not present in this design.
11. **Commerce metadata.** A Fort Pass raw claim is a tab-scoped commerce bearer
    used during setup. Checkout, reservation, redemption, and payment metadata
    are outside room E2EE, and no cross-tab recovery is claimed.
12. **Finite KeyPackage history.** The permanent digest ledger fails closed
    after 276 admitted KeyPackages. An authorized participant can consume this
    finite room-lifetime availability through valid admissions; recreation is
    the recovery path.
13. **Dependency maintenance.** `fluvio-wasm-timer` has been removed (OpenMLS
    0.10.0 uses `web-time` 1.1). The lockfile, external PQ provider vectors
    (CFRG X-Wing draft-06 KAT, OpenSSL SHAKE256 `DeriveKeyPair`, FIPS 204
    ML-DSA-44 cross-implementation vectors), and reproducible browser artifacts
    can detect dependency drift; they cannot establish that dependencies are
    defect-free.
14. **No absolute proof.** Tests, source pinning, threat analysis, and review
    reduce known risk. They cannot prove the absence of implementation,
    compiler, runtime, cryptographic-library, or deployment defects.

## Verification map

- Strict wire and application schemas: `test/protocol-v4.test.ts` and
  `test/application-events-v4.test.ts`.
- Device resume and invitation/member binding: `test/device-auth-v4.test.ts`
  and `test/room-invitation-auth-v4.test.ts`.
- Deterministic games, signatures, transcript redaction, and commit-reveal:
  `test/secure-game-reducer.test.ts`.
- Admission, causal results, resume, crash recovery, and membership barriers:
  `test/secure-room-engine.test.ts`, `test/secure-relay-v4.test.ts`, and
  `test/secure-server-runtime-v4.test.ts`.
- Durable Object terminal delivery and split raw/operation rate budgets:
  `test/secure-room-do-runtime-v4.test.ts`.
- Wrapped state, CAS persistence, replay tombstones, and locking:
  `test/replay-persistence.node.ts` and `test/mls-protocol-v4.test.ts`.
- WASM secret-residue regressions:
  `test/openmls-wasm-zeroization.test.ts`.
- Stateful relay conformance fuzzing and real-OpenMLS client chaos testing:
  `test/relay-conformance-fuzz.test.ts` and `test/participant-chaos.test.ts`.

The security remediation report records the concrete findings, source
locations, verification coverage, and residual risk decisions.

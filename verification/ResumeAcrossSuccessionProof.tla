-------------------- MODULE ResumeAcrossSuccessionProof --------------------
EXTENDS ResumeAcrossSuccession, TLAPS

vars == <<resume, succession, signer, cut, completedUnder>>
Phases == {"ready", "disconnected", "replay", "snapshot", "terminator", "complete", "waiting"}
RFields == {"phase", "connection", "request", "terminator", "persisted", "reconciled",
            "snapshotHost", "authenticatedHost", "sent", "acknowledged", "down"}
HFields == {"host", "high", "admitted", "connected", "policyHost", "policy", "attempted",
            "offered", "choice", "signedBy", "storedChoice", "grace", "fenced", "removal",
            "removeStored", "removeAcked", "retired", "switches", "consent", "badTarget"}

ResumeOK == /\ DOMAIN resume = RFields
            /\ resume.phase \in Phases
            /\ resume.connection \in {1, 2}
            /\ (resume.connection = 1 => /\ resume.phase = "ready"
                                         /\ resume.authenticatedHost = 1
                                         /\ signer = 0 /\ completedUnder = 0)
            /\ (resume.phase \in {"disconnected", "replay"} =>
                  /\ resume.authenticatedHost = 1 /\ ~resume.persisted
                  /\ ~resume.reconciled /\ ~resume.sent /\ ~resume.acknowledged)
            /\ (resume.phase \in {"replay", "snapshot", "terminator", "complete", "waiting"} =>
                  resume.terminator = (IF cut.signer = 0 THEN 1 ELSE 2))
            /\ (resume.phase \in {"snapshot", "terminator", "complete", "waiting"} =>
                  resume.persisted)
            /\ (resume.phase \in {"terminator", "complete", "waiting"} =>
                  resume.reconciled /\ resume.authenticatedHost = cut.host)
            /\ (resume.phase = "waiting" => resume.sent)
            /\ (resume.phase = "ready" /\ resume.connection = 2 => resume.acknowledged)

SuccOK == /\ DOMAIN succession = HFields
          /\ ~succession.retired
          /\ succession.high = 3 /\ succession.admitted \subseteq {1, 2, 3}
          /\ succession.connected \subseteq succession.admitted
          /\ succession.fenced \subseteq {1, 2, 3}
          /\ succession.connected \cap succession.fenced = {}
          /\ 2 \in succession.connected /\ 3 \in succession.admitted /\ 3 \notin succession.fenced
          /\ succession.host \in {1, 2} /\ succession.host \in succession.admitted
          /\ (1 \in succession.admitted => succession.host = 1)
          /\ succession.policy \subseteq {2, 3}
          /\ (succession.policyHost = 0 => succession.policy = {})
          /\ (succession.host \in succession.fenced <=> succession.offered # 0)
          /\ (succession.offered # 0 => succession.offered \in succession.policy)
          /\ (succession.host = 1 => /\ 2 \notin succession.fenced
                                     /\ (succession.offered = 0 => 2 \in succession.policy /\ 2 \notin succession.attempted /\ succession.policyHost = 1)
                                     /\ (succession.offered # 0 => succession.offered = 2))
          /\ (succession.host = 2 => 2 \notin succession.fenced /\ succession.offered = 0)

CouplingOK == /\ DOMAIN cut = {"signer", "host"}
              /\ signer \in {0, 2} /\ cut.signer \in {0, 2}
              /\ (signer = 0 <=> succession.host = 1)
              /\ (signer = 2 <=> succession.host = 2)
              /\ (cut.signer = 0 <=> cut.host = 1)
              /\ (cut.signer = 2 <=> cut.host = 2)
              /\ (cut.signer = 2 => signer = 2)
              /\ (completedUnder = 0 => ~resume.acknowledged)
              /\ (completedUnder # 0 => /\ completedUnder \in {1, 2}
                                        /\ (resume.phase = "waiting" \/ (resume.phase = "ready" /\ resume.connection = 2)))
              /\ (resume.connection = 1 => 3 \in succession.connected)
              /\ (resume.connection = 2 /\ completedUnder = 0 => 3 \notin succession.connected)

Ind == Safety /\ ResumeOK /\ SuccOK /\ CouplingOK

LEMMA FirstIsTwo == \A e \in SUBSET {2, 3} : 2 \in e => H!First(e) = 2
<1> SUFFICES ASSUME NEW e \in SUBSET {2, 3}, 2 \in e PROVE H!First(e) = 2 OBVIOUS
<1>1. \E v \in e : \A y \in e : v <= y
  BY Z3
<1>2. H!First(e) \in e /\ \A y \in e : H!First(e) <= y
  BY <1>1, Z3 DEF H!First
<1> QED BY <1>2, Z3

THEOREM Initial == ASSUME Capacity \in Nat, MaxOps \in Nat, Broken = "None" PROVE Init => Ind
  BY Z3 DEF Init, R!Init, H!Init, Ind, Safety, R!Safety, H!Safety, H!EligibleAt,
            ResumeOK, SuccOK, CouplingOK, Phases, RFields, HFields

THEOREM Preserved == ASSUME Capacity \in Nat, MaxOps \in Nat, Broken = "None", Ind PROVE Next => Ind'
<1>1. HostStep => Ind'
  <2> SUFFICES ASSUME HostStep PROVE Ind' OBVIOUS
  <2>0. UNCHANGED <<resume, signer, cut, completedUnder>> BY DEF HostStep
  <2>1. H!Disconnect(1) => Ind'
    <3> SUFFICES ASSUME H!Disconnect(1) PROVE Ind' OBVIOUS
    <3> DEFINE pool == H!EligibleAt([succession EXCEPT !.connected = @ \ {1}])
    <3>1. pool \in SUBSET {2, 3} BY Z3 DEF pool, Ind, SuccOK, HFields, H!EligibleAt
    <3>2. (succession.host = 1 /\ succession.host \notin succession.fenced) => 2 \in pool /\ H!First(pool) = 2
      <4>1. (succession.host = 1 /\ succession.host \notin succession.fenced) => 2 \in pool
        BY Z3 DEF pool, Ind, SuccOK, HFields, H!EligibleAt
      <4> QED BY <3>1, <4>1, FirstIsTwo
    <3> QED BY <2>0, <3>2, Z3 DEF pool, Ind, Safety, R!Safety, H!Safety, ResumeOK, SuccOK,
                                   CouplingOK, Phases, RFields, HFields,
                                   H!Disconnect, H!AtLoss, H!Select, H!EligibleAt
  <2>2. H!Grace => Ind'
    BY <2>0, Z3 DEF Ind, Safety, R!Safety, H!Safety, ResumeOK, SuccOK, CouplingOK,
                    Phases, RFields, HFields, H!Grace, H!Select, H!EligibleAt
  <2>3. H!Choose("accept", 2) => Ind'
    BY <2>0, Z3 DEF Ind, Safety, R!Safety, H!Safety, ResumeOK, SuccOK, CouplingOK,
                    Phases, RFields, HFields, H!Choose, H!Guests, H!EligibleAt
  <2>4. H!StoreRemove => Ind'
    BY <2>0, Z3 DEF Ind, Safety, R!Safety, H!Safety, ResumeOK, SuccOK, CouplingOK,
                    Phases, RFields, HFields, H!StoreRemove, H!EligibleAt
  <2>5. H!AckRemove => Ind'
    BY <2>0, Z3 DEF Ind, Safety, R!Safety, H!Safety, ResumeOK, SuccOK, CouplingOK,
                    Phases, RFields, HFields, H!AckRemove, H!EligibleAt
  <2>6. H!CompleteRemove => Ind'
    BY <2>0, Z3 DEF Ind, Safety, R!Safety, H!Safety, ResumeOK, SuccOK, CouplingOK,
                    Phases, RFields, HFields, H!CompleteRemove, H!EligibleAt
  <2>7. H!PublishPolicy => Ind'
    BY <2>0, Z3 DEF Ind, Safety, R!Safety, H!Safety, ResumeOK, SuccOK, CouplingOK,
                    Phases, RFields, HFields, H!PublishPolicy, H!PolicyList, H!Available, H!EligibleAt
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6, <2>7 DEF HostStep
<1>2. Handoff => Ind'
  <2> SUFFICES ASSUME Handoff PROVE Ind' OBVIOUS
  <2>1. succession.offered = 2 /\ succession.signedBy = 2 /\ succession.host = 1 /\ signer = 0
        /\ 1 \notin succession.connected /\ resume.connection = 2
    BY Z3 DEF Handoff, H!CommitAcceptance, Ind, Safety, H!Safety, SuccOK, CouplingOK, HFields
  <2>dom. DOMAIN succession = HFields /\ ~succession.retired /\ succession.high = 3 /\ ~succession.badTarget
    BY Z3 DEF Ind, Safety, H!Safety, SuccOK
  <2>2. succession' = H!AfterConsent(succession) /\ signer' = 2 /\ UNCHANGED <<resume, cut, completedUnder>>
    BY <2>1, Z3 DEF Handoff, H!CommitAcceptance
  <2>3a. DOMAIN succession' = HFields
    BY <2>2, <2>dom, Z3 DEF H!AfterConsent, HFields
  <2>3b. succession'.host = 2 /\ succession'.policyHost = 0 /\ succession'.policy = {}
         /\ succession'.offered = 0 /\ ~succession'.removeAcked
    BY <2>1, <2>2, <2>dom, Z3 DEF H!AfterConsent, HFields
  <2>3c. ~succession'.badTarget /\ 2 \in succession'.consent /\ succession'.admitted = succession.admitted \ {1}
    BY <2>1, <2>2, <2>dom, Z3 DEF H!AfterConsent, HFields
  <2>3d. ~succession'.retired
    BY <2>2, <2>dom, Z3 DEF H!AfterConsent, HFields
  <2>3e. succession'.high = 3
    BY <2>2, <2>dom, Z3 DEF H!AfterConsent, HFields
  <2>3f. succession'.connected = succession.connected
    BY <2>2, <2>dom, Z3 DEF H!AfterConsent, HFields
  <2>3g. succession'.fenced = succession.fenced
    BY <2>2, <2>dom, Z3 DEF H!AfterConsent, HFields
  <2>4. H!Safety' /\ SuccOK'
    BY <2>1, <2>3a, <2>3b, <2>3c, <2>3d, <2>3e, <2>3f, <2>3g, Z3 DEF H!Safety, H!EligibleAt, Ind, SuccOK, HFields
  <2>5. R!Safety' /\ ResumeOK' /\ CouplingOK' /\ Safety'
    BY <2>1, <2>2, <2>3b, <2>3c, <2>3d, <2>3f, <2>3g, <2>4, Z3 DEF Safety, R!Safety, ResumeOK, CouplingOK, Ind, Phases, RFields
  <2> QED BY <2>4, <2>5 DEF Ind
<1>3. DisconnectGuest => Ind'
  <2> SUFFICES ASSUME DisconnectGuest PROVE Ind' OBVIOUS
  <2>1. (succession.host \in succession.connected \/ succession.host \in succession.fenced) /\ succession.host # 3
    BY Z3 DEF DisconnectGuest, R!Disconnect, H!Disconnect, Ind, Safety, H!Safety, SuccOK, H!EligibleAt, HFields
  <2>2. succession' = [succession EXCEPT !.connected = @ \ {3}]
    BY <2>1, Z3 DEF DisconnectGuest, H!Disconnect, H!AtLoss, Ind, SuccOK, HFields
  <2> QED BY <2>2, Z3 DEF DisconnectGuest, R!Disconnect, H!Disconnect, H!EligibleAt,
                          Ind, Safety, R!Safety, H!Safety, ResumeOK, SuccOK, CouplingOK, Phases, RFields, HFields
<1>4. BeginReplay => Ind'
  BY Z3 DEF BeginReplay, R!BeginAt, Tail, Ind, Safety, R!Safety, H!Safety, H!EligibleAt,
            ResumeOK, SuccOK, CouplingOK, Phases, RFields, HFields
<1>5. GuestStep => Ind'
  <2> SUFFICES ASSUME GuestStep PROVE Ind' OBVIOUS
  <2>0. UNCHANGED <<succession, signer, cut, completedUnder>> BY DEF GuestStep
  <2>1. (\E h \in PrefixViews : R!PersistPrefixWith(h)) => Ind'
    BY <2>0, Z3 DEF PrefixViews, R!PersistPrefixWith, Ind, Safety, R!Safety, H!Safety,
                    ResumeOK, SuccOK, CouplingOK, Phases, RFields, HFields
  <2>2. R!Snapshot(cut.host) => Ind'
    BY <2>0, Z3 DEF R!Snapshot, Ind, Safety, R!Safety, H!Safety,
                    ResumeOK, SuccOK, CouplingOK, Phases, RFields, HFields
  <2>3. R!ObserveEnd(resume.terminator) => Ind'
    BY <2>0, Z3 DEF R!ObserveEnd, Ind, Safety, R!Safety, H!Safety,
                    ResumeOK, SuccOK, CouplingOK, Phases, RFields, HFields
  <2>4. R!SendCompletion => Ind'
    BY <2>0, Z3 DEF R!SendCompletion, Ind, Safety, R!Safety, H!Safety,
                    ResumeOK, SuccOK, CouplingOK, Phases, RFields, HFields
  <2>5. R!Crash => Ind'
    BY <2>0, Z3 DEF R!Crash, Ind, Safety, R!Safety, H!Safety,
                    ResumeOK, SuccOK, CouplingOK, Phases, RFields, HFields
  <2>6. R!Restore => Ind'
    BY <2>0, Z3 DEF R!Restore, Ind, Safety, R!Safety, H!Safety,
                    ResumeOK, SuccOK, CouplingOK, Phases, RFields, HFields
  <2> QED BY <2>1, <2>2, <2>3, <2>4, <2>5, <2>6 DEF GuestStep
<1>6. RelayAccept => Ind'
  <2> SUFFICES ASSUME RelayAccept PROVE Ind' OBVIOUS
  <2>1. cut.signer = signer /\ cut.host = succession.host /\ resume.authenticatedHost = succession.host
    BY Z3 DEF RelayAccept, Tail, Ind, Safety, R!Safety, ResumeOK, CouplingOK, RFields
  <2>2. (succession.host \in succession.connected \/ succession.host \in succession.fenced) /\ succession.host # 3
    BY Z3 DEF Ind, Safety, H!Safety, SuccOK, H!EligibleAt, HFields
  <2>3. succession' = [succession EXCEPT !.connected = @ \cup {3}]
    BY <2>2, Z3 DEF RelayAccept, H!Reconnect, H!AtLoss, Ind, SuccOK, HFields
  <2> QED BY <2>1, <2>3, Z3 DEF RelayAccept, Tail, H!EligibleAt,
                                 Ind, Safety, R!Safety, H!Safety, ResumeOK, SuccOK, CouplingOK,
                                 Phases, RFields, HFields
<1>7. ReceiveAck => Ind'
  BY Z3 DEF ReceiveAck, R!Acknowledge, Ind, Safety, R!Safety, H!Safety,
            ResumeOK, SuccOK, CouplingOK, Phases, RFields, HFields
<1> QED BY <1>1, <1>2, <1>3, <1>4, <1>5, <1>6, <1>7 DEF Next

THEOREM Safe == ASSUME Capacity \in Nat, MaxOps \in Nat, Broken = "None" PROVE Init /\ [][Next]_vars => []Safety
<1>1. Init => Ind BY Initial
<1>2. Ind /\ [Next]_vars => Ind'
  <2>1. Ind /\ Next => Ind' BY Preserved
  <2>2. Ind /\ UNCHANGED vars => Ind'
    BY Z3 DEF vars, Ind, Safety, R!Safety, H!Safety, H!EligibleAt, ResumeOK, SuccOK, CouplingOK
  <2> QED BY <2>1, <2>2
<1>3. Ind => Safety BY DEF Ind
<1> QED BY <1>1, <1>2, <1>3, PTL
=============================================================================

------------------------- MODULE ReconnectRaceProof -------------------------
EXTENDS ReconnectRace, TLAPS

vars == <<s>>
Fields == {"host", "socket", "guest", "fenced", "staleClosed", "badClose", "badCandidate",
           "offer", "next", "signed", "visible", "now", "until", "issued", "restored", "declined"}

Ind == /\ DOMAIN s = Fields
       /\ Safety
       /\ s.host \in {0, 1, 2, 3}
       /\ s.socket \in {"none", "B"}
       /\ s.guest \in {"offline", "replaying", "active"}
       /\ s.offer \in {0, 2, 3}
       /\ s.next \in {0, 2, 3}
       /\ s.signed \in {0, 2, 3}
       /\ s.visible \in {0, 2, 3}
       /\ s.now \in Nat /\ s.issued \in Nat /\ s.until \in Nat
       /\ (~s.fenced => s.host = 1 /\ s.offer = 0 /\ s.next = 2 /\ s.signed = 0 /\ s.visible = 0)
       /\ (s.fenced => s.next # 2)
       /\ (s.offer # 0 => s.signed \in {0, s.offer} /\ s.visible \in {0, s.offer})

THEOREM Initial == ASSUME Capacity \in Nat, MaxOps \in Nat, Broken = "None" PROVE Init => Ind
  BY Z3 DEF Init, Ind, Fields, Safety

THEOREM Preserved == ASSUME Capacity \in Nat, MaxOps \in Nat, Broken = "None", Ind PROVE Next => Ind'
<1>1. ReopenHost => Ind'
  BY Z3 DEF ReopenHost, Ind, Fields, Safety
<1>2. StaleClose => Ind'
  BY Z3 DEF StaleClose, Prompt, Ind, Fields, Safety
<1>3. GuestBegin => Ind'
  BY Z3 DEF GuestBegin, Prompt, Ind, Fields, Safety
<1>4. GuestComplete => Ind'
  BY Z3 DEF GuestComplete, Prompt, Ind, Fields, Safety
<1>5. Advance => Ind'
  BY Z3 DEF Advance, Ind, Fields, Safety
<1>6. Restart => Ind'
  BY Z3 DEF Restart, Ind, Fields, Safety
<1>7. Deliver => Ind'
  BY Z3 DEF Deliver, Ind, Fields, Safety
<1>8. Choose => Ind'
  BY Z3 DEF Choose, Ind, Fields, Safety
<1>9. Accept => Ind'
  BY Z3 DEF Accept, Ind, Fields, Safety
<1>10. NextOffer => Ind'
  BY Z3 DEF NextOffer, Ind, Fields, Safety
<1> QED BY <1>1, <1>2, <1>3, <1>4, <1>5, <1>6, <1>7, <1>8, <1>9, <1>10 DEF Next

THEOREM Safe == ASSUME Capacity \in Nat, MaxOps \in Nat, Broken = "None" PROVE Init /\ [][Next]_vars => []Safety
<1>1. Init => Ind BY Initial
<1>2. Ind /\ [Next]_vars => Ind'
  <2>1. Ind /\ Next => Ind' BY Preserved
  <2>2. Ind /\ UNCHANGED vars => Ind' BY Z3 DEF vars, Ind, Fields, Safety
  <2> QED BY <2>1, <2>2
<1>3. Ind => Safety BY DEF Ind
<1> QED BY <1>1, <1>2, <1>3, PTL
=============================================================================

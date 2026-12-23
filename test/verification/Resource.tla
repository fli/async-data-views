--------------------------- MODULE Resource ---------------------------
EXTENDS Naturals

\* One resource key. Zero denotes no data (or a transport failure in Reply).
\* high is historical knowledge. kept is the available fallback, even while
\* refreshing. An outstanding retired transport may ignore cancellation.
VARIABLES high, kept, phase, retired, writing
data == <<high, kept, phase, retired>>
vars == <<data, writing>>
Revisions == 1..3
\* Alternate labels distinguish replacing a pending request from joining
\* it. Labels are local to consecutive attempts, never global identities.
Pending == phase \in {"pending1", "pending2"}
Closed == phase = "closed"

Init ==
    /\ high = 0 /\ kept = 0
    /\ phase = "cold" /\ retired = FALSE /\ writing = FALSE

Read ==
    /\ phase' = IF phase = "cold" THEN "pending1" ELSE phase
    /\ UNCHANGED <<high, kept, retired, writing>>

Request ==
    /\ phase' = IF phase = "pending1" THEN "pending2" ELSE "pending1"
    /\ retired' = (retired \/ Pending)
    /\ UNCHANGED <<high, kept>>

Refresh == ~Closed /\ Request /\ UNCHANGED writing

Reply(r) ==
    /\ Pending
    /\ UNCHANGED <<retired, writing>>
    /\ IF r = 0
       THEN /\ phase' = "failed" /\ UNCHANGED <<high, kept>>
       ELSE IF r < high
            THEN /\ phase' = IF kept = 0 THEN "stale" ELSE "ready"
                 /\ UNCHANGED <<high, kept>>
            ELSE /\ phase' = "ready" /\ high' = r /\ kept' = r

\* An unsolicited equal value can fill a missing copy, but cannot stand
\* in for a fresh answer when the same value is already known.
Accept(r) == ~Closed /\ (r > high \/ (r = high /\ kept = 0))
Observe(r) ==
    /\ UNCHANGED writing
    /\ high' = r /\ kept' = r /\ phase' = "ready"
    /\ retired' = (retired \/ Pending)

Publish(r) == IF Accept(r) THEN Observe(r) ELSE UNCHANGED vars
\* An observer can detect a binding that contradicts a retained value.
Conflict(r) == kept = r /\ UNCHANGED vars
Command(r) == ~Closed /\ Publish(r)
Hydrate(r) == ~Closed /\ IF Accept(r) THEN Observe(r) ELSE Read

\* Eviction can reclaim only idle values. It never retracts knowledge.
Evict ==
    /\ ~Closed
    /\ UNCHANGED <<high, retired, writing>>
    /\ IF Pending THEN UNCHANGED <<kept, phase>>
                  ELSE /\ kept' = 0 /\ phase' = "cold"

Late(r) ==
    /\ retired /\ r \in 0..3
    /\ retired' = FALSE
    /\ UNCHANGED <<high, kept, phase, writing>>

Dispose ==
    /\ phase' = "closed" /\ kept' = 0
    /\ retired' = (retired \/ Pending)
    /\ UNCHANGED <<high, writing>>

\* One optional resource-targeted write starts on a committed view.
\* With no usable target data a live reader needs a new request, even
\* when an older one is still pending. Cold keys stay lazy.
BeginWrite == phase = "ready" /\ ~writing /\ writing' = TRUE /\ UNCHANGED data
\* 0 = no target row, 1 = undecodable row, 2 = lost response.
Invalidate(kind) ==
    /\ kind \in 0..2
    /\ writing /\ writing' = FALSE
    /\ IF Closed \/ phase = "cold" THEN UNCHANGED data ELSE Request

Finish == \E r \in 0..3 : Reply(r)
Next ==
    \/ Read \/ Refresh \/ Evict \/ Dispose \/ BeginWrite
    \/ \E kind \in 0..2 : Invalidate(kind)
    \/ \E r \in 0..3 : Reply(r)
    \/ \E r \in 0..3 : Late(r)
    \/ \E r \in Revisions : Publish(r)
    \/ \E r \in Revisions : Conflict(r)
    \/ \E r \in Revisions : Command(r)
    \/ \E r \in Revisions : Hydrate(r)

\* If a current request stays outstanding, assume a current reply
\* eventually arrives, including transport failure. Retired work need
\* never reply. No assumption of eventual success or fresh server data.
Spec == Init /\ [][Next]_vars /\ WF_vars(Finish)
WellFormed ==
    /\ high \in 0..3 /\ kept \in {0, high} /\ retired \in BOOLEAN /\ writing \in BOOLEAN
    /\ phase \in {"cold", "pending1", "pending2", "ready", "failed", "stale", "closed"}
    /\ (phase = "ready" => kept > 0)
    /\ (phase \in {"cold", "stale", "closed"} => kept = 0)
Monotone == [][high' >= high]_vars
NoRevival == [][Closed => (phase' = "closed" /\ high' = high)]_vars
LateIsSilent == [][(retired /\ ~retired') => UNCHANGED <<high, kept, phase, writing>>]_vars
Progress == Pending ~> ~Pending
=======================================================================

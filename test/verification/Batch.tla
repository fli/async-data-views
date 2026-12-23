----------------------------- MODULE Batch -----------------------------
EXTENDS Integers

\* Two concurrent readers share one physical request. Each row is either
\* waiting (0), a revision (1..3), failed (-1) or disposed (-2).
VARIABLES a, b, outstanding, aborted
vars == <<a, b, outstanding, aborted>>
Revisions == 1..3
Waiting == 0
Failed == -1
Closed == -2
NeedsReply == a = Waiting \/ b = Waiting

Init == a = Waiting /\ b = Waiting /\ outstanding = TRUE /\ aborted = FALSE

\* Independent publications and atomic command batches can retire either
\* row. An unusable batch contributes no information, even its valid row.
Deliver(x, y) ==
    /\ outstanding /\ a # Closed
    /\ a' = IF x > a THEN x ELSE a
    /\ b' = IF y > b THEN y ELSE b
    /\ aborted' = (a' # Waiting /\ b' # Waiting)
    /\ UNCHANGED outstanding

First(r) == Deliver(r, Waiting)
Second(r) == Deliver(Waiting, r)
Both(x, y) == Deliver(x, y)
Malformed == outstanding /\ a # Closed /\ UNCHANGED vars

Dispose ==
    /\ outstanding /\ a # Closed
    /\ a' = Closed /\ b' = Closed /\ aborted' = TRUE
    /\ UNCHANGED outstanding

\* The transport may still reply after cancellation. For a retired row
\* even a higher revision in that reply is irrelevant.
Complete(x, y) ==
    /\ outstanding /\ outstanding' = FALSE
    /\ a' = IF a = Waiting THEN x ELSE a
    /\ b' = IF b = Waiting THEN y ELSE b
    /\ UNCHANGED aborted

Reply(x, y) == Complete(x, y)
Fail == Complete(Failed, Failed)
Done == ~outstanding /\ UNCHANGED vars
Next ==
    \/ \E r \in Revisions : First(r)
    \/ \E r \in Revisions : Second(r)
    \/ \E x, y \in Revisions : Both(x, y)
    \/ \E x, y \in Revisions : Reply(x, y)
    \/ Malformed \/ Dispose \/ Fail \/ Done

Spec == Init /\ [][Next]_vars
Lifetime ==
    /\ (outstanding => (aborted = ~NeedsReply))
    /\ (~outstanding => ~NeedsReply)
    /\ ((a = Closed) = (b = Closed))
RetiredRowsStable ==
    [][(outstanding /\ ~outstanding') =>
        ((a # Waiting => a' = a) /\ (b # Waiting => b' = b))]_vars
========================================================================

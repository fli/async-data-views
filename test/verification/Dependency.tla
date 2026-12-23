------------------------- MODULE Dependency --------------------------
EXTENDS Integers
\* A retained value (1), a refresh and a dispatched write. The projection
\* can start before or after the write. An observer keeps demanding the
\* leaf. Attempt 1 predates the write response, attempt 2 replaces it.
VARIABLES active, cached, kept, parent, writing, retired
vars == <<active, cached, kept, parent, writing, retired>>
Cold == -2
Failed == -1
Waiting == 0

Init ==
    /\ kept = 1 /\ active = 1 /\ cached = Waiting
    /\ parent = Cold /\ writing = TRUE /\ retired = FALSE

\* A second caller may join an in-flight projection or reuse its result.
Join ==
    /\ parent' = IF parent = Cold THEN cached ELSE parent
    /\ UNCHANGED <<active, cached, kept, writing, retired>>

\* Completing a read removes its right to accept joiners at the same time
\* that a result becomes available. Its callbacks may still be running.
Finish(r) ==
    /\ active' = 0
    /\ cached' = IF r = 0 THEN Failed ELSE r
    /\ kept' = IF r = 0 THEN kept ELSE r
    /\ parent' = IF parent = Waiting THEN cached' ELSE parent
    /\ UNCHANGED writing

Reply(r) ==
    /\ (active = 1 /\ r \in {0, 2}) \/ (active = 2 /\ r = 3)
    /\ Finish(r) /\ UNCHANGED retired

Publish ==
    /\ active = 1 /\ Finish(2) /\ retired' = TRUE

\* A commit without a target row invalidates the leaf and its parent.
\* A waiting projection follows the replacement even if the old read hangs.
Invalidate ==
    /\ writing /\ writing' = FALSE
    /\ retired' = (retired \/ active = 1)
    /\ active' = 2 /\ cached' = Waiting
    /\ parent' = IF parent = Waiting THEN Waiting ELSE Cold
    /\ UNCHANGED kept

Late ==
    /\ retired /\ retired' = FALSE
    /\ UNCHANGED <<active, cached, kept, parent, writing>>

Next == Join \/ Publish \/ Invalidate \/ Late \/ \E r \in {0, 2, 3} : Reply(r)
Spec == Init /\ [][Next]_vars /\ WF_vars(Reply(3))

Joinable == (active # 0) = (cached = Waiting)
Coherent == parent = Cold \/ parent = cached
Fresh == ~writing => (active # 1 /\ cached \in {Waiting, 3})
Follow == (~writing /\ parent = Waiting) ~> (parent = 3)
======================================================================

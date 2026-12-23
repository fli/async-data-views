---------------------------- MODULE Owner -----------------------------
\* One mounted owner displays A. B, then C, can be requested. Resolution
\* prepares a render, but a separate gate holds back its React commit.
VARIABLES requested, prepared, committed, pending, gates, failed
vars == <<requested, prepared, committed, pending, gates, failed>>
None == ""
Keys == {"B", "C"}

Init ==
    /\ requested = "A" /\ committed = "A" /\ prepared = None
    /\ pending = {} /\ gates = {} /\ failed = FALSE

\* Superseding a selection abandons its preparation. Network replies and
\* React retries can still arrive after abandonment or unmount.
Request(k) ==
    /\ requested = (IF k = "B" THEN "A" ELSE "B")
    /\ requested' = k /\ prepared' = None /\ failed' = FALSE
    /\ pending' = pending \cup {k} /\ UNCHANGED <<committed, gates>>

Prepare(k) ==
    /\ k \in pending /\ pending' = pending \ {k}
    /\ prepared' = IF k = requested THEN k ELSE prepared
    /\ gates' = gates \cup {k}
    /\ UNCHANGED <<requested, committed, failed>>

Fail(k) ==
    /\ k \in pending /\ pending' = pending \ {k}
    /\ failed' = (failed \/ requested = k)
    /\ UNCHANGED <<requested, prepared, committed, gates>>

Release(k) ==
    /\ k \in gates /\ gates' = gates \ {k}
    /\ committed' = IF k = prepared THEN k ELSE committed
    /\ prepared' = IF k = prepared THEN None ELSE prepared
    /\ UNCHANGED <<requested, pending, failed>>

Unmount ==
    /\ requested # None
    /\ requested' = None /\ committed' = None /\ prepared' = None
    /\ failed' = FALSE /\ UNCHANGED <<pending, gates>>

Done == requested = None /\ pending = {} /\ gates = {} /\ UNCHANGED vars
Next ==
    \/ \E k \in Keys : Request(k) \/ Prepare(k) \/ Fail(k) \/ Release(k)
    \/ Unmount
    \/ Done

Spec == Init /\ [][Next]_vars
Selection ==
    /\ (prepared # None => (prepared = requested /\ prepared \in gates))
    /\ (failed => (committed # requested /\ prepared = None))
    /\ ((requested = None) = (committed = None))
CommitOnly ==
    [][(committed' # committed /\ committed' # None) =>
          (committed' = prepared /\ committed' = requested)]_vars
Detached == [][requested = None => requested' = None]_vars
=======================================================================

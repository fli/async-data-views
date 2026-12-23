--------------------------- MODULE Receipt ----------------------------
\* One dispatched command. The server effect is invisible to the client.
\* A newer resource version could also be the work of another writer.
VARIABLES applied, phase, token, closed, version
vars == <<applied, phase, token, closed, version>>
Active == phase \in {"execute", "recover"}
Final == phase \in {"committed", "committed-with-unusable-response", "rejected"}

Init ==
    /\ applied = FALSE /\ phase = "execute" /\ version = 1
    /\ token = FALSE /\ closed = FALSE

\* A request can reach the server even after a lost response or disposal.
Apply ==
    /\ ~applied /\ ~Final
    /\ applied' = TRUE /\ UNCHANGED <<phase, token, closed, version>>

Publish == /\ version' = IF closed THEN version ELSE 2
           /\ UNCHANGED <<applied, phase, token, closed>>

\* Loss gives no evidence. A provider can also explicitly report unknown
\* and include a usable snapshot without resolving the command.
Uncertain(withData) ==
    /\ Active
    /\ phase' = "unknown" /\ token' = (token \/ ~closed)
    /\ version' = IF withData /\ ~closed THEN 2 ELSE version
    /\ UNCHANGED <<applied, closed>>

\* The binding is authoritative about the result of this operation ID.
Confirm(usable, withData) ==
    /\ Active /\ applied
    /\ phase' = IF usable THEN "committed" ELSE "committed-with-unusable-response"
    /\ version' = IF withData /\ ~closed THEN 2 ELSE version
    /\ UNCHANGED <<applied, token, closed>>

Reject ==
    /\ Active /\ ~applied
    /\ phase' = "rejected" /\ UNCHANGED <<applied, token, closed, version>>

Recover ==
    /\ token
    /\ phase' = IF ~closed /\ phase = "unknown" THEN "recover" ELSE phase
    /\ UNCHANGED <<applied, token, closed, version>>

Dispose == closed' = TRUE /\ UNCHANGED <<applied, phase, token, version>>

Next ==
    \/ Apply \/ Publish \/ Reject \/ Recover \/ Dispose
    \/ \E withData \in BOOLEAN : Uncertain(withData)
    \/ \E usable, withData \in BOOLEAN : Confirm(usable, withData)

Spec == Init /\ [][Next]_vars
Honest == Final => (applied = (phase # "rejected"))
Stable == [][Final => phase' = phase]_vars
NoReplay == [][phase # "execute" => phase' # "execute"]_vars
=======================================================================

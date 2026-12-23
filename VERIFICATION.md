# Consistency contract for resources, commands and views

A scope remembers the highest revision it has accepted for each resource and
canonical key. Call this the **floor**. It may forget the value at that revision.
A reader can still be waiting for a fresh answer while the old value is
available as a fallback.

## Assumptions

- The binding gives each key a stable total revision order. Equal revisions
  mean the same canonical raw data. Keys, schemas, decoders, projections and
  revision comparisons are deterministic and free of side effects.
- A server transfer belongs to the intended scope and resource. The application
  partitions scopes and enforces write preconditions on the server.
- A transport can hang, ignore cancellation, reject or answer out of order.
  Cancellation is a local decision. It says nothing about a server commit.

## Laws

| Law | Observable behaviour |
| --- | --- |
| R1 · Monotonicity | A read, publication, command response or committed server transfer cannot lower the floor. |
| R2 · Equality | When the value at the floor is retained, a conflicting value at that revision is an error. A matching unsolicited value cannot satisfy an independent refresh. After eviction an equal revision can restore the missing copy. |
| R3 · Supersession | A retired read has no authority, even if its reply carries a higher revision. A newer accepted snapshot releases waiting readers without waiting for the old transport. |
| R4 · Sharing | Concurrent demand for the same key shares the current attempt. Refresh replaces that attempt. Withdrawing a row from a shared request cancels the transport only when no requested row needs it. |
| R5 · Failure | A failed read preserves the floor. A stale answer to a current read returns the retained value if available. Otherwise it fails. Repeated reads share the failure until refresh, replacement or eviction. |
| R6 · Eviction | Reclaiming an idle value preserves its floor. The scope may retain one revision per previously observed key until disposal. |
| R7 · Atomicity | Validate a command's snapshot batch before publishing any of it. Apply all accepted rows before waking readers or invoking abort listeners. Independent deliveries across keys carry no transaction guarantee. |
| R8 · Write evidence | A commit with a missing target row or invalid snapshot batch invalidates the target. A lost response leaves the outcome unknown. In either case an interested reader must be able to replace a pre-write request immediately. A malformed snapshot cannot undo a commit. |
| R9 · Disposal | Disposal releases pending readers, refuses new work and prevents late replies from restoring data. An already dispatched command can still report its outcome. |
| R10 · Dependencies | An invalidated computation can follow its new dependencies even if a retired dependency never answers. An independent reader of that dependency keeps its request. |
| R11 · Joining a read | Once invalidated, a settled read cannot supply data or an error to a new computation, even while its promise callbacks are still running. |

### Command receipts

| Law | Observable behaviour |
| --- | --- |
| C1 · Evidence | A newer resource or an unrelated publication cannot resolve an unknown command. Only an authoritative result for that operation can establish success or rejection. |
| C2 · Identity | Recovery calls the recovery binding with the same operation ID, scope key, cancellation signal and immutable payload. The binding may receive a new request object. Concurrent calls with a token share one attempt. Another unknown result allows another recovery with that token. |
| C3 · Finality | An acknowledged commit survives invalid output. Once recovery gives a definitive answer, the same token returns that answer while the scope remains live. A closed scope refuses further recovery. Later attempts cannot rewrite a previously returned result. |

### React selection

| Law | Observable behaviour |
| --- | --- |
| O1 · Selection | Changing the requested key can start a read. Preparing a replacement leaves the last committed selection visible until React commits that replacement. |
| O2 · Abandonment | Failure preserves the committed selection. A superseded read or suspended render cannot replace a later selection when it finishes. Unmount ends ownership. |
| O3 · Write authority | Of the snapshots captured from this mounted reader, only its committed snapshot can start a targeted write. A blocked attempt never reaches the binding. An already dispatched operation may finish after unmount. |

R1 describes accepted knowledge. React can keep a previous committed selection
visible during a transition. Initial DOM hydration can render the server's
revision before switching to newer client knowledge. A server cannot rely on
the client detecting equal-revision conflicts after the old value is evicted.

## What the models cover

Each TLA+ module defines behaviour independently of the TypeScript implementation.
The [graph walker](test/verification/graph.ts) records every reachable state and
labelled transition, including actions with the same endpoints. The replay
drivers start from a public scope and check observable effects through the built
package. They never seed private cache entries.

| Model | States | Transitions | Replay strategy |
| --- | ---: | ---: | --- |
| [Resource](test/verification/Resource.tla) | 126 | 2,214 | Shortest prefix to each source state plus every outgoing action and a final read |
| [Batch](test/verification/Batch.tla) | 43 | 468 | Every transition plus 18 same-turn publication pairs |
| [Receipt](test/verification/Receipt.tla) | 52 | 218 | Every transition plus 69 paths that traverse a retry loop and take an exit |
| [Dependency](test/verification/Dependency.tla) | 20 | 50 | 46 complete histories plus 162 microtask schedules |
| [Owner](test/verification/Owner.tla) | 29 | 71 | 94 complete histories in React Strict Mode |

**Resource and batch.** One key has three possible revisions, one targeted
write, and a current request. Alternating request labels distinguish replacement
from joining. One late event drains retired requests together. The liveness
property assumes weak fairness of current replies, including failures. Retired
transports may remain silent. [Replay](test/verification/replay.ts) checks
dispatch counts, cancellation, waiting readers, snapshots and errors. It uses
real eviction pressure and structured-cloned server data. The batch model adds
two rows in one physical request, reverse-order replies, atomic pair updates
and malformed commands. In a same-turn pair, check cancellation immediately
after each publication and both original readers before the late reply.

**Receipts.** One operation starts after dispatch. Its hidden server effect can
precede or follow a lost response. A confirmation can independently carry usable
output and a resource snapshot. The provider must tell the truth about a
definitive outcome. [Replay](test/verification/receipt.ts) checks earlier
results, concurrent recovery, token reuse, closure and data independently.
A shortest prefix alone can miss a completed promise left behind after
`unknown → recover → unknown`. The loop paths try another recovery.

**Read mechanism.** The [refinement check](test/verification/dependency.ts)
starts the abstract resource at `Publish(1) → BeginWrite → Refresh`. It follows
every reachable pair of dependency and resource states. A parent join maps to
a read, an uncovered commit to invalidation, and a retired response to a late
reply. Each step must preserve the floor, retained value, phase, pending
attempt identity, retirement and write state. The parent may finish before
invalidation, remain blocked across it or start afterward. Weak fairness of
the replacement reply is required for eventual completion.

For a refresh that succeeds, fails or is replaced by publication, the driver
varies the delay before the write response from zero to eight microtasks and
the delay before the parent read over zero, one and three microtasks. It runs
each order with direct and batched dispatch. A reader racing the write may
finish first. A projection evaluated after invalidation must agree with the
replacement leaf in both its serialized data and its React value.

**Selection.** [Owner replay](test/verification/owner.ts) mounts A, then can
request B and C. A read response and a separate Suspense gate control when a
candidate is prepared and when React can commit it. The driver observes the
DOM, intermediate layout commits, key matching and update state. It challenges
every retained snapshot with a real command after every event, including
late completions after unmount. The binding rejects admitted probes without
publishing data. A stale target must be refused before dispatch.

For the two acyclic scenarios the walker visits every branch to completion,
taking each self-loop once per visit. Two histories reaching the same model
state can leave different promises or cached projections in a faulty runtime.
For example, a completed projection must also be invalidated when the leaf
changes. Checking just a waiting projection misses this case.

## Boundaries and maintenance

- [Generated histories](test/verification.test.ts) interleave two resource keys
  in one scope. Fast-check shrinks failures. Eviction and disposal affect both.
- [Negative controls](test/mutations.test.ts) import the original models into a
  test module and add a forbidden action or withhold fairness. Each must give
  a named counterexample. Separate runtime controls check the same trace on
  the ordinary build and on an in-memory faulty build.
- The [fault adapter](test/verification/faults.ts) selects JavaScript syntax
  nodes within private methods. A missing or ambiguous site is a setup failure.
  Only an assertion during replay counts as detection. Private refactors can
  require adapter changes. The public behaviour suite imports no injector.
- The finite graphs exhaust their stated bounds. Replay samples real schedules.
  It does not prove arbitrary concurrency, server idempotency, freshness of a
  provider's revision order or eventual network success. Keep integration
  checks for [changing pagination dependencies](test/pages.test.ts),
  [React lifetimes](test/lifetime.test.ts), [hydration](test/transfer.test.ts),
  [scale](test/scaling.test.ts) and [compiler behaviour](test/types.test.ts).

## Run locally

Use the versions in `mise.toml` from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm verify
pnpm check
```

`pnpm verify` runs the models, controls and focused integration cases.
`pnpm check` includes the full test suite and static checks. To compare an
alternative implementation against the contract independently of fault setup,
build it and run the two suites separately.

```sh
pnpm build
node --test test/verification.test.ts
node --test test/mutations.test.ts
```

For longer histories use `ADV_RUNS` and `ADV_SEED`. Add `ADV_PATH` from a
fast-check failure to reproduce a shrunk example with the same seed and run count.

```sh
ADV_RUNS=4096 ADV_SEED=761234 pnpm verify
```

For an independent model check, point `TLA_JAR` at the Java TLC distribution.
Run in a copy so TLC state files stay outside the checkout.

```sh
work=$(mktemp -d)
cp test/verification/*.tla test/verification/*.cfg "$work"
(cd "$work" && for spec in Resource Batch Receipt Dependency Owner
do
  java -cp "$TLA_JAR" tlc2.TLC "$spec" || exit 1
done)
```

Preserve the event order when reducing a failure. Review counterexamples and
changes in reachable states before updating expected counts. Retire a
handwritten case only once replay observes its guarantees, including timing,
and catches the faults for which it supplied coverage.

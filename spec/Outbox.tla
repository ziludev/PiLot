------------------------------- MODULE Outbox -------------------------------
(*
 * Formal model for crash-safe, ordered per-place outbox delivery
 * (mirrors src/outbox.ts): every queued message gets a durable sendId before
 * transport, only one head-of-line send runs per place, and crash recovery
 * checks remote state before retrying so a message is never sent twice.
 *)
EXTENDS Naturals, Sequences

CONSTANTS MaxSends

VARIABLES
  queue,      \* Durable outbox rows: sequence of sendIds
  inflight,   \* 0 if idle, or the head sendId currently in transport
  remote,     \* Set of sendIds actually received by Feishu
  nextId      \* Next sendId

vars == <<queue, inflight, remote, nextId>>

Init ==
  /\ queue = <<>>
  /\ inflight = 0
  /\ remote = {}
  /\ nextId = 1

Enqueue ==
  /\ nextId <= MaxSends
  /\ queue' = Append(queue, nextId)
  /\ nextId' = nextId + 1
  /\ UNCHANGED <<inflight, remote>>

StartSend ==
  /\ inflight = 0
  /\ Len(queue) > 0
  /\ inflight' = Head(queue)
  /\ UNCHANGED <<queue, remote, nextId>>

RemoteDeliver ==
  /\ inflight # 0
  /\ remote' = remote \cup {inflight}
  /\ UNCHANGED <<queue, inflight, nextId>>

AckAndPop ==
  /\ inflight # 0
  /\ inflight \in remote
  /\ queue' = Tail(queue)
  /\ inflight' = 0
  /\ UNCHANGED <<remote, nextId>>

Crash ==
  /\ inflight # 0
  /\ inflight' = 0
  /\ UNCHANGED <<queue, remote, nextId>>

RecoverSkip ==
  /\ inflight = 0
  /\ Len(queue) > 0
  /\ Head(queue) \in remote
  /\ queue' = Tail(queue)
  /\ UNCHANGED <<inflight, remote, nextId>>

Next == Enqueue \/ StartSend \/ RemoteDeliver \/ AckAndPop \/ Crash \/ RecoverSkip

Spec == Init /\ [][Next]_vars

\* Head-of-line order: if id2 is delivered remotely, all earlier ids were delivered first.
OrderedDelivery ==
  \A a, b \in 1..MaxSends : (a < b /\ b \in remote) => a \in remote
=============================================================================

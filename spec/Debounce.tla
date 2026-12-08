------------------------------ MODULE Debounce ------------------------------
(*
 * Formal state-machine model for per-conversation message batching/debounce
 * (mirrors src/batching.ts): incoming messages buffer until a debounce window
 * elapses, then flush as a single batch without losing messages across races.
 *)
EXTENDS Naturals, Sequences

CONSTANTS MaxMessages

VARIABLES
  inbox,      \* Sequence of buffered message IDs waiting to flush
  flushed,    \* Sequence of delivered batches (each a sequence of IDs)
  timerActive,\* Whether a debounce timer is armed
  nextId      \* Next synthetic message ID

vars == <<inbox, flushed, timerActive, nextId>>

Init ==
  /\ inbox = <<>>
  /\ flushed = <<>>
  /\ timerActive = FALSE
  /\ nextId = 1

Arrive ==
  /\ nextId <= MaxMessages
  /\ inbox' = Append(inbox, nextId)
  /\ timerActive' = TRUE
  /\ nextId' = nextId + 1
  /\ UNCHANGED flushed

Flush ==
  /\ timerActive = TRUE
  /\ Len(inbox) > 0
  /\ flushed' = Append(flushed, inbox)
  /\ inbox' = <<>>
  /\ timerActive' = FALSE
  /\ UNCHANGED nextId

Next == Arrive \/ Flush

Spec == Init /\ [][Next]_vars

\* No message is ever lost or duplicated once accepted.
TotalFlushed ==
  LET SumLen[i \in 0..Len(flushed)] ==
        IF i = 0 THEN 0 ELSE Len(flushed[i]) + SumLen[i - 1]
  IN SumLen[Len(flushed)]

NoLossOrDup == TotalFlushed + Len(inbox) = nextId - 1
=============================================================================

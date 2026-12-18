// -*- mode: Bluespec; -*-
//
// room.qnt — the BroadcastMessage room as a finite automaton (design for #22-#26).
//
// What is modelled
// ----------------
// * The ROOM (pure core, mirrors src/broadcast-message.do/room-machine.ts):
//     Room = Idle | Live, per-connection phase Greeting | Open | Closing(reason),
//     an outbox of pending deliveries, the stored alarm and the clock.
//     `transition(room, event) -> room` and `fx(room) -> List[Effect]` are pure.
// * The DRIVER (the only impure part): every handler rebuilds the room from what
//   survives hibernation (`rebuild`: ctx.getWebSockets() + attachments +
//   auto-response timestamps + storage alarm + now), applies one event, then settles
//   it in ROUNDS: it computes fx(room) once, runs those effects in order against the
//   runtime and feeds each completion event back through `transition`, and recomputes
//   fx(room) only when the round is used up, or right after a failed send or greet
//   (the only completions that add an effect: a close). It stops when fx(room) is empty
//   ("settles"). A round equals running fx(room)[0] one at a time, since every other
//   completion removes exactly its own effect (`roundsMatchSteps`); it computes fx a
//   constant number of times per handler instead of once per effect.
//   Each handler is ONE atomic action: the driver never awaits between rebuild and
//   settle. The only awaited call is storage.getAlarm() BEFORE rebuild in createRoom
//   (storage I/O holds the input gate); storage writes are issued without awaiting
//   (output gates order them); onConnect is called but not awaited — a sync throw is
//   GreetFailed at once, a rejected promise is delivered later as its own event.
// * The ENVIRONMENT: clients connect, ping (auto-response, no wake), send frames,
//   close, error; the runtime delivers webSocketClose / webSocketError later
//   (`pending`); any send may throw (nondeterministic `failing` set); the alarm
//   fires at its deadline; the clock ticks; the instance may hibernate.
// * Hibernation: `hibernate` wipes `mem`, the only in-memory var. No ROOM action
//   reads `mem` (it exists to show that nothing depends on in-memory state, #25).
// * Idempotency keys (automatic retries): broadcast(message, { idempotencyKey }) is
//   `publishOnce`. It awaits ctx.storage.get of the recent keys (`storedKeys`, which
//   hibernation keeps), so the room knows them as KeysStored; every other handler knows
//   them as KeysUnknown. A key not among them is remembered (KeysUnsaved, the Remember
//   effect puts the newest MAX_KEYS, then Remembered) and the message is published; a key
//   among them is the same room. A runtime retry of a call that already ran is the same
//   action again with the same key. A key longer than MAX_IDEMPOTENCY_KEY_LENGTH (128) is
//   refused by broadcast() before the storage read (no event, nothing changes), which keeps
//   the stored list within one storage value: every key modelled here is a valid one.
// * Key conflicts: each remembered key carries the digest of the message it published
//   (`msg`; the driver computes it with crypto.subtle before the storage read). The same
//   key with the same message is a duplicate (the same room); the same key with another
//   message is a CONFLICT (someone else claimed the key first): nothing is delivered, swept
//   or written, and the room emits Refuse(key), which the driver turns into a rejected call
//   (IdempotencyKeyConflictError) after the room settled. A plain key stored by an earlier
//   version (a LEGACY entry, msg LEGACY_MSG) has an unknown message, so it is a conflict for
//   every message: suppressing it could drop a different message silently.
//
// Constants (instances at the bottom)
//   CLIENT_MODE    "relay" | "ignore"          option clientMessages (#22)
//   STRATEGY       "alarm" | "lazy"            option autoCloseStrategy (#23)
//   AUTO_CLOSE     bool                        option autoClose
//   BUG            "none" on correct instances, or the one bug a bug instance reproduces:
//     "legacyRelay"         relay even in ignore mode                    (pre-#22 code)
//     "abortOnThrow"        a throwing send aborts the broadcast         (pre-#24 code)
//     "noCloseReply"        a peer close / webSocketError is not answered (pre-#24 code)
//     "noCloseOnFail"       a failed send does not close that socket     (pre-#24 code)
//     "noCloseOnGreetFail"  a throwing / rejecting onConnect keeps the socket open (#26)
//     "deleteOnIdle"        an empty room deletes the alarm, also from a sync handler
//                           that only knows it as Unknown (deletes a subclass's alarm)
//     "rearmEmpty"          an alarm firing on an empty room re-arms (wakes forever)
//     "fixedBound"          settle is capped at a constant (FIXED_BOUND), not 2 * fx(room).length:
//                           a broadcast to a room larger than the cap stops mid-delivery
//     "oneStepPerEffect"    settle is capped at fx(room).length: too small once a send or
//                           greet fails and swaps itself for a close (why the factor is 2)
//     "noDedup"             a keyed broadcast is published even if its key is remembered
//     "noRemember"          the key is kept in the room only, never put to storage: the next
//                           handler rebuilds without it (lost, as on hibernation)
//     "wipeKeys"            an unkeyed broadcast, which never read the keys, puts an empty list
//     "wholeRound"          settle runs the rest of a round after a failed send or greet,
//                           although that failure changed fx(room) (e.g. an alarm is set
//                           for a socket whose onConnect threw)
//     "keyOnly"             dedup on the key alone (pre-digest code): a key claimed first
//                           with other content suppresses a later message silently
//     "legacyDuplicate"     a legacy entry (message unknown) is taken for the same message
//     "swallowRefusal"      the room refuses a conflict, but the driver only logs it and
//                           resolves the call: the caller never learns its message was dropped
//
// Invariants (must hold on every correct* instance)
//   ignoreNoClientFrames  in ignore mode no client frame is ever sent to anyone
//   failedSendNoStarve    a failed send never prevents delivery to the other
//                         targeted open sockets of the same handler step
//   noSendToClosed        every send attempt targets a socket the runtime has open
//                         and whose close/error the room has not already handled
//   peerClosesAnswered    quiescent => no socket left peer-closing or errored: every
//                         webSocketClose is replied to and webSocketError closes (#24)
//   failedSendClosed      a socket whose send failed is closed in the same step (#24)
//   greetFailureCloses    quiescent => no socket whose onConnect threw or rejected is
//                         still open (#26)
//   syncLeavesAlarm       a handler that only knows the alarm as Unknown (broadcast,
//                         webSocketMessage / Close / Error) never sets or deletes it
//   noRearmWhenEmpty      alarm() never leaves an alarm stored when no socket is open:
//                         an empty room wakes at most once (the alarm is never deleted)
//   staleBound            alarm strategy + autoClose: an open socket is never idle
//                         longer than TIMEOUT + INTERVAL (alarm fires on time)
//   staleNeverReceives    lazy strategy + autoClose: no send to a stale socket
//   lazyNeverWakes        lazy strategy: the alarm never wakes the object
//   onceDelivered         a keyed broadcast whose key is among the newest MAX_KEYS accepted
//                         keys (reference model `recentKeys`) attempts no send: a retried
//                         keyed broadcast is delivered once while its key is in the window
//   syncLeavesKeys        a handler that knows the keys as KeysUnknown never writes them
//   suppressOnlyDuplicates  a keyed broadcast is suppressed (neither published nor refused)
//                         only if an earlier keyed broadcast published the same key with the
//                         same message (ghost `everPublished`)
//   conflictNeverSilent   a keyed broadcast that is not published and is not such a duplicate
//                         rejects its call: a conflicting key never causes silent loss
//   settles               every handler settles within bound(state) = 2 * fx(room).length
//                         steps, fx(room) taken right after its event (settle runs exactly
//                         that many steps, then fx(room) must be empty)
//   roundsMatchSteps      settling in rounds leaves the same world (runtime, storage, room,
//                         ghosts) as running fx(room)[0] one step at a time
//   safety                conjunction of the above
//
// Reachability witnesses (VIOLATED BY DESIGN; a violation proves the guarded
// path is reached, it is not a bug)
//   witnessFailWithDelivery   a step where one send failed and another delivered
//   witnessStaleClosed        a stale socket closed by the room
//   witnessWakeWithSockets    a hibernated object woken while sockets are open
//   witnessClientRelayed      a client frame relayed (relay mode only)
//   witnessAlarmSendsToStale  alarm strategy: a stale socket can still receive until
//                             the next alarm (why staleNeverReceives is lazy-only)
//   witnessLateGreetFailure   onConnect's promise rejects after connect settled
//   witnessLazyUnbounded      lazy strategy: an idle room keeps a stale socket open
//                             past TIMEOUT + INTERVAL (why staleBound is alarm-only)
//   witnessDuplicateSuppressed  a repeated key targeting an open socket delivered nothing
//   witnessKeyEvicted         a key evicted from the window is accepted and sent again
//                             (exactly-once holds only within the last MAX_KEYS keys)
//   witnessConflictRefused    the same key with another message rejected its call
//   witnessLegacyRefused      ... where the earlier entry is a legacy (plain) key
//
// Commands: specs/check.sh runs all of the below and fails on an unexpected verdict.
//   npx -y @informalsystems/quint@0.35.0 typecheck specs/room.qnt
//   # must hold (safety):
//   npx -y @informalsystems/quint@0.35.0 run specs/room.qnt --main=<correctRelayAlarm|correctIgnoreLazy|correctIgnoreOff> \
//     --invariant=safety --max-steps=30 --max-samples=10000 --seed=1
//   # must be violated (bug instances reproduce the legacy code):
//   ... --main=bugRelay --invariant=ignoreNoClientFrames
//   ... --main=bugSend  --invariant=failedSendNoStarve
//   ... --main=bugDeleteAlarm  --invariant=syncLeavesAlarm
//   ... --main=bugRearm        --invariant=noRearmWhenEmpty
//   ... --main=bugCloseReply   --invariant=peerClosesAnswered
//   ... --main=bugSendNoClose  --invariant=failedSendClosed
//   ... --main=bugGreetNoClose --invariant=greetFailureCloses
//   ... --main=bugFixedBound   --invariant=settles
//   ... --main=bugOneStep      --invariant=settles
//   ... --main=bugNoDedup      --invariant=onceDelivered
//   ... --main=bugNoRemember   --invariant=onceDelivered
//   ... --main=bugWipeKeys     --invariant=syncLeavesKeys
//   ... --main=bugWholeRound   --invariant=roundsMatchSteps
//   ... --main=bugKeyOnly         --invariant=suppressOnlyDuplicates
//   ... --main=bugLegacyDuplicate --invariant=suppressOnlyDuplicates
//   ... --main=bugSwallowRefusal  --invariant=conflictNeverSilent
//   # must hold (the two key invariants are distinct):
//   ... --main=bugSwallowRefusal  --invariant=suppressOnlyDuplicates
//   # witnesses (must be violated):
//   ... --main=correctRelayAlarm --invariant=<witnessFailWithDelivery|witnessStaleClosed|witnessWakeWithSockets|witnessClientRelayed|witnessAlarmSendsToStale|witnessLateGreetFailure|witnessDuplicateSuppressed|witnessKeyEvicted|witnessConflictRefused|witnessLegacyRefused>
//   ... --main=correctIgnoreLazy --invariant=<witnessStaleClosed|witnessLazyUnbounded>
//
// Results (2026-12-18, quint 0.35.0, --max-steps=30 --max-samples=10000 --seed=1):
//   safety: [ok] on correctRelayAlarm, correctIgnoreLazy, correctIgnoreOff
//           (every trace reaches 31 states: no deadlock); `settles` now runs settle for
//           exactly 2 * fx(room).length steps, so it holds only within that bound
//   bugFixedBound / bugOneStep: `settles` [violation] (a constant cap, or one step per
//           effect, is too small)
//   bug instances and all witnesses: [violation] as expected
// Idempotency keys (2026-12-18, same options; witnessLazyUnbounded with --max-samples=40000):
//   safety (now with onceDelivered, syncLeavesKeys): [ok] on the three correct instances
//   bugNoDedup / bugNoRemember: onceDelivered [violation]; bugWipeKeys: syncLeavesKeys [violation]
//   witnessDuplicateSuppressed, witnessKeyEvicted: [violation] as expected. The extra action
//   dilutes the sampler: witnessLazyUnbounded is first violated after ~19 000 samples, so
//   check.sh runs that one check with 40 000.
// Settling in rounds (2026-12-18, same options): safety (now with roundsMatchSteps) [ok] on
//   the three correct instances; bugWholeRound: roundsMatchSteps [violation].
// Key conflicts (2026-12-18, same options; messages MSGS = {1, 2}, an initial legacy entry
//   chosen nondeterministically): safety (now with suppressOnlyDuplicates,
//   conflictNeverSilent) [ok] on the three correct instances; bugKeyOnly and
//   bugLegacyDuplicate: suppressOnlyDuplicates [violation]; bugSwallowRefusal:
//   conflictNeverSilent [violation] but suppressOnlyDuplicates [ok]; witnessConflictRefused,
//   witnessLegacyRefused: [violation] as expected; every earlier verdict unchanged (also
//   witnessLazyUnbounded at 40 000 samples).

module room {
  const CLIENT_MODE: str
  const STRATEGY: str
  const AUTO_CLOSE: bool
  // "none" on correct instances; otherwise the one bug the instance reproduces (see header)
  const BUG: str

  pure val SOCKETS = Set(1, 2, 3)
  pure val TIMEOUT = 3
  pure val INTERVAL = 2
  pure val MAX_TIME = 14
  pure val FIXED_BOUND = 2 // bug "fixedBound" only
  // idempotency keys: more keys than MAX_KEYS, so the bound (256 in the code) evicts
  pure val KEYS = Set(1, 2, 3)
  pure val MAX_KEYS = 2
  // message contents (the digest the driver computes); 0 is LEGACY_MSG, never a real one
  pure val MSGS = Set(1, 2)
  pure val LEGACY_MSG = 0

  pure val MANAGE_ALARM = AUTO_CLOSE and STRATEGY == "alarm"
  pure val LAZY_SWEEP = AUTO_CLOSE and STRATEGY == "lazy"
  pure val RELAYS = CLIENT_MODE == "relay" or BUG == "legacyRelay"

  pure def max(a: int, b: int): int = if (a > b) a else b

  // ---------------------------------------------------------------- room (pure)

  // Unknown: a synchronous handler (broadcast / webSocketMessage / webSocketClose /
  // webSocketError) cannot await storage.getAlarm(); it never sets an alarm. No handler
  // ever deletes the alarm: it may be a subclass's own (as on main, an alarm firing on an
  // empty room closes nothing and does not re-arm).
  type Alarm = NoAlarm | Armed(int) | Unknown
  // The recently processed idempotency keys (broadcast's idempotencyKey), newest last, at
  // most MAX_KEYS. KeysUnknown: the handler did not read them (only a keyed broadcast
  // awaits ctx.storage.get); KeysUnsaved: a key was added and the Remember effect (a
  // storage put of the whole list) is pending; KeysStored: the list equals storage.
  // Each entry is the key and the digest of the message it published (`msg`); an entry
  // stored by an earlier version (a plain key) has msg LEGACY_MSG: its message is unknown.
  type Entry = { key: int, msg: int }
  type Keys = KeysUnknown | KeysStored(List[Entry]) | KeysUnsaved(List[Entry])
  type CloseReason = PeerClose | Fault | Stale
  type ConnPhase = Greeting | Open | Closing(CloseReason)
  type Conn = { phase: ConnPhase, lastSeen: int }
  type Origin = Server | Client(int)
  type Delivery = { to: int, origin: Origin }
  // refusals: the keys of keyed broadcasts that conflicted (same key, another message), in
  // order; fx reports each to its caller (Refuse), and Refused removes it
  type View = { conns: int -> Conn, outbox: List[Delivery], alarm: Alarm, keys: Keys, refusals: List[int], now: int }
  type Room = Idle({ alarm: Alarm, keys: Keys, refusals: List[int], now: int }) | Live(View)

  type Event =
    | Connected(int)
    | Greeted(int)
    | GreetFailed(int)
    | Published(Set[int])
    // broadcast(message, { idempotencyKey }): delivered unless the key is among the keys;
    // `msg` is the message's digest (computed by the driver before the storage read)
    | PublishedOnce({ target: Set[int], key: int, msg: int })
    | Remembered
    | Refused(int)
    | ClientMsg(int)
    | Sent(int)
    | SendFailed(int)
    | PeerClosed(int)
    | Errored(int)
    | CloseDone(int)
    | AlarmFired
    | AlarmSet(int)
    | AlarmDeleted // bug "deleteOnIdle" only

  // DeleteAlarm: bug "deleteOnIdle" only
  // Refuse(key): reject the keyed broadcast's call with IdempotencyKeyConflictError
  type Effect = Refuse(int) | Remember(List[Entry]) | Close(int) | Greet(int) | Send(Delivery) | SetAlarm(int) | DeleteAlarm

  pure def emptyOutbox: List[Delivery] = List()
  pure def noKeys: List[Entry] = List()
  pure def noRefusals: List[int] = List()

  pure def view(r: Room): View = match r {
    | Idle(x) => { conns: Map(), outbox: emptyOutbox, alarm: x.alarm, keys: x.keys, refusals: x.refusals, now: x.now }
    | Live(v) => v
  }

  pure def toRoom(v: View): Room =
    if (v.conns.keys().size() == 0) Idle({ alarm: v.alarm, keys: v.keys, refusals: v.refusals, now: v.now }) else Live(v)

  // the entries with this key (at most one, except under bug "noDedup")
  pure def entriesOf(l: List[Entry], key: int): List[Entry] = l.select(e => e.key == key)

  pure def removeFirstInt(l: List[int], x: int): List[int] =
    l.foldl({ out: noRefusals, done: false }, (acc, y) =>
      if (not(acc.done) and y == x) { ...acc, done: true } else { ...acc, out: acc.out.append(y) }).out

  // append, then keep the newest MAX_KEYS
  pure def rememberKey(l: List[Entry], x: Entry): List[Entry] = {
    val l1 = l.append(x)
    if (l1.length() > MAX_KEYS) l1.slice(l1.length() - MAX_KEYS, l1.length()) else l1
  }

  pure def isStale(c: Conn, now: int): bool = now - c.lastSeen >= TIMEOUT
  pure def isOpen(c: Conn): bool = c.phase == Open
  pure def isClosing(c: Conn): bool = match c.phase {
    | Closing(_) => true
    | _ => false
  }

  pure def ids(v: View, p: Conn => bool): Set[int] = v.conns.keys().filter(s => p(v.conns.get(s)))
  pure def openIds(v: View): Set[int] = ids(v, isOpen)

  // conns in `ss` -> Closing(reason); their pending deliveries are dropped
  pure def markClosing(v: View, ss: Set[int], reason: CloseReason): View = {
    ...v,
    conns: v.conns.keys().mapBy(s =>
      if (ss.contains(s)) { ...v.conns.get(s), phase: Closing(reason) } else v.conns.get(s)),
    outbox: v.outbox.select(d => not(ss.contains(d.to))),
  }

  // lazy strategy (#23): stale open conns are closed before anything is delivered
  pure def sweep(v: View): View =
    if (LAZY_SWEEP) markClosing(v, ids(v, c => isOpen(c) and isStale(c, v.now)), Stale) else v

  pure def enqueue(v: View, targets: Set[int], o: Origin): View =
    { ...v, outbox: targets.fold(v.outbox, (l, s) => l.append({ to: s, origin: o })) }

  pure def removeFirst(l: List[Delivery], s: int): List[Delivery] =
    l.foldl({ out: emptyOutbox, done: false }, (acc, d) =>
      if (not(acc.done) and d.to == s) { ...acc, done: true } else { ...acc, out: acc.out.append(d) }).out

  // the event's subject may be unknown to the rebuilt room (readyState no longer OPEN)
  pure def upsertClosing(v: View, s: int, reason: CloseReason): View = {
    ...v,
    conns: v.conns.put(s, { phase: Closing(reason), lastSeen: v.now }),
    outbox: v.outbox.select(d => d.to != s),
  }

  pure def drop(v: View, s: int): View = {
    ...v,
    conns: v.conns.keys().exclude(Set(s)).mapBy(k => v.conns.get(k)),
    outbox: v.outbox.select(d => d.to != s),
  }

  pure def setPhaseIf(v: View, s: int, src: ConnPhase, dst: ConnPhase): View =
    if (v.conns.keys().contains(s) and v.conns.get(s).phase == src)
      { ...v, conns: v.conns.set(s, { ...v.conns.get(s), phase: dst }) }
    else v

  pure def enqueuePublished(v: View, target: Set[int]): View = {
    val sv = sweep(v)
    enqueue(sv, openIds(sv).intersect(target), Server)
  }

  // A key not among the keys: remember it with the message (Unsaved until the Remember
  // effect completes) and publish. The key with the same message: a duplicate, the same room
  // (nothing delivered, nothing swept, nothing written). The key with another message, or a
  // legacy entry whose message is unknown: a conflict, refused (reported to the caller),
  // nothing delivered, swept or written either, so the earlier entry stays as it was.
  // Bugs: "keyOnly" dedups on the key alone (a conflict is suppressed silently, the reported
  // finding); "legacyDuplicate" takes a legacy entry for the same message.
  pure def judgeOnce(v: View, ks: List[Entry], p: { target: Set[int], key: int, msg: int }): View = {
    val found = entriesOf(ks, p.key)
    if (found.length() > 0 and BUG != "noDedup") {
      val earlier = found[0].msg
      val same = earlier == p.msg or BUG == "keyOnly" or (BUG == "legacyDuplicate" and earlier == LEGACY_MSG)
      if (same) v else { ...v, refusals: v.refusals.append(p.key) }
    } else {
      val ks1 = rememberKey(ks, { key: p.key, msg: p.msg })
      enqueuePublished({ ...v, keys: if (BUG == "noRemember") KeysStored(ks1) else KeysUnsaved(ks1) }, p.target)
    }
  }

  pure def transition(r: Room, e: Event): Room = {
    val v = view(r)
    toRoom(match e {
      | Connected(s) => sweep({ ...v, conns: v.conns.put(s, { phase: Greeting, lastSeen: v.now }) })
      | Greeted(s) => setPhaseIf(v, s, Greeting, Open)
      // sync throw (phase Greeting) or a later rejection of onConnect's promise (phase Open)
      | GreetFailed(s) =>
          if (BUG == "noCloseOnGreetFail") setPhaseIf(v, s, Greeting, Open)
          else setPhaseIf(setPhaseIf(v, s, Greeting, Closing(Fault)), s, Open, Closing(Fault))
      // bug "wipeKeys": a handler that never read the keys writes the empty list
      | Published(target) =>
          if (BUG == "wipeKeys" and v.keys == KeysUnknown) enqueuePublished({ ...v, keys: KeysUnsaved(noKeys) }, target)
          else enqueuePublished(v, target)
      // the driver always reads the keys before a keyed broadcast; Unknown is the same room
      | PublishedOnce(p) => match v.keys {
          | KeysUnknown => v
          | KeysStored(ks) => judgeOnce(v, ks, p)
          | KeysUnsaved(ks) => judgeOnce(v, ks, p)
        }
      | Remembered => match v.keys {
          | KeysUnsaved(ks) => { ...v, keys: KeysStored(ks) }
          | _ => v
        }
      | Refused(key) => { ...v, refusals: removeFirstInt(v.refusals, key) }
      | ClientMsg(s) => {
          val sv = sweep(v)
          if (RELAYS) enqueue(sv, openIds(sv), Client(s)) else sv
        }
      | Sent(s) => { ...v, outbox: removeFirst(v.outbox, s) }
      | SendFailed(s) =>
          if (BUG == "noCloseOnFail") { ...v, outbox: removeFirst(v.outbox, s) }
          else if (v.conns.keys().contains(s)) markClosing(v, Set(s), Fault) else v
      | PeerClosed(s) => if (BUG == "noCloseReply") drop(v, s) else upsertClosing(v, s, PeerClose)
      | Errored(s) => if (BUG == "noCloseReply") drop(v, s) else upsertClosing(v, s, Fault)
      | CloseDone(s) => drop(v, s)
      | AlarmFired =>
          if (MANAGE_ALARM) markClosing(v, ids(v, c => isOpen(c) and isStale(c, v.now)), Stale) else v
      | AlarmSet(at) => { ...v, alarm: Armed(at) }
      | AlarmDeleted => { ...v, alarm: NoAlarm }
    })
  }

  // first: the storage put is issued before any send, so the output gate holds those sends
  // (and the RPC reply) until the key is durable
  pure def rememberFx(k: Keys): List[Effect] = match k {
    | KeysUnsaved(ks) => [Remember(ks)]
    | _ => List()
  }

  // the conflicts, reported first (no I/O: the driver records them and rejects the call)
  pure def refuseFx(refusals: List[int]): List[Effect] = refusals.foldl(List(), (l, k) => l.append(Refuse(k)))

  pure def fx(r: Room): List[Effect] = match r {
    // an empty room never touches the alarm; the bugs: delete it (the reviewed regression),
    // or re-arm it when the alarm fires on an empty room. A keyed broadcast to an empty room
    // still remembers its key.
    | Idle(x) => refuseFx(x.refusals).concat(rememberFx(x.keys)).concat(
        if (MANAGE_ALARM and BUG == "deleteOnIdle" and x.alarm != NoAlarm) [DeleteAlarm]
        else if (MANAGE_ALARM and BUG == "rearmEmpty" and x.alarm == NoAlarm) [SetAlarm(x.now + INTERVAL)]
        else List())
    | Live(v) => {
        val closes = ids(v, isClosing).fold(List(), (l, s) => l.append(Close(s)))
        val greets = ids(v, c => c.phase == Greeting).fold(List(), (l, s) => l.append(Greet(s)))
        val sends = v.outbox.foldl(List(), (l, d) => l.append(Send(d)))
        val wantsAlarm = MANAGE_ALARM and v.alarm == NoAlarm and ids(v, c => not(isClosing(c))).size() > 0
        val alarms = if (wantsAlarm) [SetAlarm(v.now + INTERVAL)] else List()
        refuseFx(v.refusals).concat(rememberFx(v.keys)).concat(closes).concat(greets).concat(sends).concat(alarms)
      }
  }

  // ---------------------------------------------------------------- runtime

  type RtPhase = RtUnused | RtOpen | RtPeerClosing | RtServerClosing | RtErrored | RtDone
  type RtSock = { phase: RtPhase, connectedAt: int, lastPong: int }
  // EvGreetFailed: onConnect returned a promise that rejected after connect settled
  type RtEvent = EvClose(int) | EvError(int) | EvGreetFailed(int)
  type Attempt = { to: int, origin: Origin, rtOpen: bool, handled: bool, stale: bool }

  var sockets: int -> RtSock        // ctx.getWebSockets() + attachments + auto-response ts
  var storedAlarm: Alarm            // ctx.storage alarm
  var now: int
  var pending: Set[RtEvent]         // webSocketClose / webSocketError not yet delivered
  var awake: bool
  var mem: Set[int]                 // in-memory cache; wiped by hibernate; never read by the room
  // ghosts
  var attempts: List[Attempt]
  var handled: Set[int]             // sockets whose close/error event the room processed
  var stepTargets: Set[int]
  var stepFailed: Set[int]
  var stepGot: Set[int]
  var closedStale: Set[int]
  var alarmWakes: int
  var wokeWithSockets: bool
  var unsettled: bool
  var roundDiverged: bool           // settle in rounds left another world than step by step
  var greetFailedSocks: Set[int]    // sockets whose onConnect threw or rejected
  var syncChangedAlarm: bool        // a handler that only knows the alarm as Unknown changed it
  var rearmedEmpty: bool            // alarm() left an alarm stored with no open socket
  var storedKeys: List[Entry]       // ctx.storage idempotency keys; survives hibernation
  // ghosts for idempotency keys
  var recentKeys: List[Entry]       // the newest MAX_KEYS distinct keys accepted, with their
                                    // messages (reference model; legacy entries included)
  var everAccepted: Set[int]        // every key ever accepted
  var everPublished: Set[Entry]     // every (key, message) a keyed broadcast published
  var wrongSuppress: bool           // a keyed broadcast was neither published nor refused
                                    // although no earlier one published its (key, message)
  var silentLoss: bool              // ... was not published and its caller was not told,
                                    // although no earlier one published its (key, message)
  var conflictTold: bool            // a conflicting keyed broadcast was rejected (told)
  var legacyTold: bool              // ... a conflict with a legacy (pre-digest) entry
  var redelivered: bool             // a broadcast whose key was in recentKeys attempted a send
  var suppressed: bool              // ... was suppressed although it targeted an open socket
  var reaccepted: bool              // an evicted key was accepted (and sent) again
  var syncChangedKeys: bool         // a handler that knows the keys as Unknown wrote them

  pure def lastSeenOf(k: RtSock): int = max(k.connectedAt, k.lastPong)

  pure def rebuild(sk: int -> RtSock, a: Alarm, k: Keys, t: int): Room =
    toRoom({
      conns: sk.keys().filter(s => sk.get(s).phase == RtOpen)
        .mapBy(s => { phase: Open, lastSeen: lastSeenOf(sk.get(s)) }),
      outbox: emptyOutbox,
      alarm: a,
      keys: k,
      refusals: noRefusals,
      now: t,
    })

  type World = {
    room: Room, sk: int -> RtSock, alarm: Alarm, keys: List[Entry],
    attempts: List[Attempt], handled: Set[int],
    // refused: the room emitted Refuse; told: the caller's call was rejected (bug
    // "swallowRefusal": the driver only logs the refusal and resolves the call)
    refused: bool, told: bool,
    targets: Set[int], failed: Set[int], got: Set[int], closedStale: Set[int],
    later: Set[RtEvent], greetFailed: Set[int],
  }

  pure def setRt(sk: int -> RtSock, s: int, p: RtPhase): int -> RtSock =
    sk.set(s, { ...sk.get(s), phase: p })

  pure def closeRt(p: RtPhase): RtPhase = match p {
    | RtOpen => RtServerClosing
    | RtPeerClosing => RtDone          // reply completes the handshake (#24)
    | RtErrored => RtDone
    | _ => p                           // close on a closing/done socket: caught, no-op
  }

  pure def reasonOf(r: Room, s: int): CloseReason = match r {
    | Idle(_) => Fault
    | Live(v) => match v.conns.get(s).phase {
        | Closing(reason) => reason
        | _ => Fault
      }
  }

  // run one effect against the runtime and feed its completion event back
  pure def runEffect(w: World, ef: Effect, failing: Set[int], rejecting: Set[int], t: int): World = match ef {
    // recorded by the driver, which rejects the call once the room settled
    | Refuse(k) => { ...w, refused: true, told: BUG != "swallowRefusal", room: transition(w.room, Refused(k)) }
    // ctx.storage.put, not awaited (ordered; the output gate holds the sends until durable)
    | Remember(ks) => { ...w, keys: ks, room: transition(w.room, Remembered) }
    | Close(s) => {
        val stale = reasonOf(w.room, s) == Stale
        { ...w,
          sk: setRt(w.sk, s, closeRt(w.sk.get(s).phase)),
          closedStale: if (stale) w.closedStale.union(Set(s)) else w.closedStale,
          room: transition(w.room, CloseDone(s)) }
      }
    // onConnect is called, not awaited: a sync throw fails now, a rejection later
    | Greet(s) =>
        if (failing.contains(s)) {
          ...w, room: transition(w.room, GreetFailed(s)), greetFailed: w.greetFailed.union(Set(s)),
        }
        else {
          ...w,
          room: transition(w.room, Greeted(s)),
          later: if (rejecting.contains(s)) w.later.union(Set(EvGreetFailed(s))) else w.later,
        }
    | Send(d) => {
        val k = w.sk.get(d.to)
        val a = { to: d.to, origin: d.origin, rtOpen: k.phase == RtOpen,
                  handled: w.handled.contains(d.to), stale: t - lastSeenOf(k) >= TIMEOUT }
        val ok = k.phase == RtOpen and not(failing.contains(d.to))
        val w1 = { ...w, attempts: w.attempts.append(a) }
        if (ok) { ...w1, got: w1.got.union(Set(d.to)), room: transition(w1.room, Sent(d.to)) }
        else {
          val r1 = transition(w1.room, SendFailed(d.to))
          val r2 = if (BUG == "abortOnThrow") toRoom({ ...view(r1), outbox: emptyOutbox }) else r1
          { ...w1, failed: w1.failed.union(Set(d.to)), room: r2 }
        }
      }
    | SetAlarm(at) => { ...w, alarm: Armed(at), room: transition(w.room, AlarmSet(at)) }
    | DeleteAlarm => { ...w, alarm: NoAlarm, room: transition(w.room, AlarmDeleted) }
  }

  // The bound is derived from the room, as in room-machine.ts: 2 * fx(room).length steps
  // (a send or greet may swap itself for one close). `settles` therefore checks that every
  // handler terminates within bound(state). Bug "fixedBound" caps it at a constant smaller
  // than a full room needs (the fixed 10 000 cap a review flagged, scaled down to 3 sockets).
  pure def settleBound(r: Room): int =
    if (BUG == "fixedBound") FIXED_BOUND
    else if (BUG == "oneStepPerEffect") fx(r).length()
    else 2 * fx(r).length()

  // The reference: run fx(room)[0], feed its event back, recompute fx(room); repeat.
  pure def settleSteps(w: World, failing: Set[int], rejecting: Set[int], t: int): World =
    range(0, settleBound(w.room)).foldl(w, (acc, _) => {
      val effs = fx(acc.room)
      if (effs.length() == 0) acc else runEffect(acc, effs.head(), failing, rejecting, t)
    })

  // a failed send or greet: its completion swaps the effect for a close, so fx(room) changed
  pure def swaps(w: World, ef: Effect, failing: Set[int]): bool = match ef {
    | Send(d) => not(w.sk.get(d.to).phase == RtOpen and not(failing.contains(d.to)))
    | Greet(s) => failing.contains(s)
    | _ => false
  }

  // The driver (room-machine.ts settle): rounds. fx(room) is computed when the round is used
  // up; a failed send or greet ends the round early (bug "wholeRound": it does not). The
  // bound counts effects run, as in settleSteps.
  pure def settle(w: World, failing: Set[int], rejecting: Set[int], t: int): World =
    range(0, settleBound(w.room)).foldl({ w: w, round: List() }, (acc, _) => {
      val effs = if (acc.round.length() == 0) fx(acc.w.room) else acc.round
      if (effs.length() == 0) acc
      else {
        val ef = effs.head()
        val ended = swaps(acc.w, ef, failing) and BUG != "wholeRound"
        { w: runEffect(acc.w, ef, failing, rejecting, t), round: if (ended) List() else effs.tail() }
      }
    }).w

  pure def targetsOf(r: Room): Set[int] = view(r).outbox.foldl(Set(), (acc, d) => acc.union(Set(d.to)))

  // one handler invocation: rebuild -> transition(event) -> settle.
  // `alarmBefore` is what the handler can know about the stored alarm (Unknown in
  // sync handlers, NoAlarm inside alarm(), the stored value in async createRoom).
  // `keysBefore`: KeysStored(storedKeys) for a keyed broadcast (it awaits ctx.storage.get),
  // KeysUnknown for every other handler.
  action handle(ev: Event, alarmBefore: Alarm, keysBefore: Keys, isAlarm: bool): bool = {
    nondet failing = SOCKETS.powerset().oneOf()
    val r1 = transition(rebuild(sockets, alarmBefore, keysBefore, now), ev)
    val w0: World = {
      room: r1, sk: sockets, alarm: if (isAlarm) NoAlarm else storedAlarm, keys: storedKeys,
      attempts: attempts,
      handled: match ev {
        | PeerClosed(s) => handled.union(Set(s))
        | Errored(s) => handled.union(Set(s))
        | _ => handled
      },
      targets: targetsOf(r1), failed: Set(), got: Set(), closedStale: closedStale, later: Set(),
      refused: false, told: false,
      greetFailed: match ev {
        | GreetFailed(s) => greetFailedSocks.union(Set(s))
        | _ => greetFailedSocks
      },
    }
    val w = settle(w0, failing, Set(), now)
    val diverged = w != settleSteps(w0, failing, Set(), now)
    val openNow = sockets.keys().filter(s => sockets.get(s).phase == RtOpen)
    val openAfter = w.sk.keys().filter(s => w.sk.get(s).phase == RtOpen)
    // idempotency ghosts, against the reference model recentKeys (not the room's own list)
    val keyed = match ev { | PublishedOnce(_) => true | _ => false }
    val key = match ev { | PublishedOnce(p) => p.key | _ => 0 }
    val msg = match ev { | PublishedOnce(p) => p.msg | _ => 0 }
    val pair = { key: key, msg: msg }
    val keyTarget = match ev { | PublishedOnce(p) => p.target | _ => Set() }
    val known = entriesOf(recentKeys, key)
    val knownMsg = if (known.length() > 0) known[0].msg else -1
    val fresh = keyed and known.length() == 0
    val dup = keyed and known.length() > 0 and knownMsg == msg
    val conflict = keyed and known.length() > 0 and knownMsg != msg
    val sent = w.attempts.length() > attempts.length()
    // what the room did, observed: it accepted the key (its list changed), or it refused
    val published = keyed and view(r1).keys != keysBefore
    val justified = everPublished.contains(pair)
    all {
      sockets' = w.sk,
      storedAlarm' = w.alarm,
      storedKeys' = w.keys,
      recentKeys' = if (fresh) rememberKey(recentKeys, pair) else recentKeys,
      everAccepted' = if (fresh) everAccepted.union(Set(key)) else everAccepted,
      everPublished' = if (published) everPublished.union(Set(pair)) else everPublished,
      wrongSuppress' = (wrongSuppress or (keyed and not(published) and not(w.refused) and not(justified))),
      silentLoss' = (silentLoss or (keyed and not(published) and not(w.told) and not(justified))),
      conflictTold' = (conflictTold or (conflict and w.told)),
      legacyTold' = (legacyTold or (conflict and knownMsg == LEGACY_MSG and w.told)),
      redelivered' = (redelivered or (dup and sent)),
      suppressed' = (suppressed or (dup and not(sent) and keyTarget.intersect(openNow).size() > 0)),
      reaccepted' = (reaccepted or (fresh and everAccepted.contains(key) and sent)),
      syncChangedKeys' = (syncChangedKeys or (keysBefore == KeysUnknown and w.keys != storedKeys)),
      attempts' = w.attempts,
      handled' = w.handled,
      stepTargets' = w.targets,
      stepFailed' = w.failed,
      stepGot' = w.got,
      closedStale' = w.closedStale,
      unsettled' = (unsettled or fx(w.room).length() > 0),
      roundDiverged' = (roundDiverged or diverged),
      alarmWakes' = if (isAlarm) alarmWakes + 1 else alarmWakes,
      wokeWithSockets' = (wokeWithSockets or (not(awake) and openNow.size() > 0)),
      greetFailedSocks' = w.greetFailed,
      syncChangedAlarm' = (syncChangedAlarm or (alarmBefore == Unknown and w.alarm != storedAlarm)),
      rearmedEmpty' = (rearmedEmpty or (isAlarm and w.alarm != NoAlarm and openAfter.size() == 0)),
      awake' = true,
      mem' = openAfter,
    }
  }

  action keepKeys: bool = all {
    storedKeys' = storedKeys, recentKeys' = recentKeys, everAccepted' = everAccepted,
    everPublished' = everPublished, wrongSuppress' = wrongSuppress, silentLoss' = silentLoss,
    conflictTold' = conflictTold, legacyTold' = legacyTold,
    redelivered' = redelivered, suppressed' = suppressed, reaccepted' = reaccepted,
    syncChangedKeys' = syncChangedKeys,
  }

  action keepGhosts: bool = all {
    keepKeys,
    attempts' = attempts, handled' = handled, stepTargets' = Set(), stepFailed' = Set(),
    stepGot' = Set(), closedStale' = closedStale, alarmWakes' = alarmWakes,
    wokeWithSockets' = wokeWithSockets, unsettled' = unsettled, roundDiverged' = roundDiverged,
    greetFailedSocks' = greetFailedSocks, syncChangedAlarm' = syncChangedAlarm, rearmedEmpty' = rearmedEmpty,
  }

  // ---------------------------------------------------------------- actions

  // fetch /rooms/:id -> acceptWebSocket + serializeAttachment, then the Connected handler
  action connect: bool = {
    nondet s = SOCKETS.oneOf()
    nondet failing = SOCKETS.powerset().oneOf()
    nondet rejecting = SOCKETS.powerset().oneOf()
    val sk1 = sockets.set(s, { phase: RtOpen, connectedAt: now, lastPong: now })
    // the handler sees the freshly accepted socket
    val r1 = transition(rebuild(sk1, storedAlarm, KeysUnknown, now), Connected(s))
    val w0: World = { room: r1, sk: sk1, alarm: storedAlarm, keys: storedKeys, attempts: attempts, handled: handled,
                      refused: false, told: false,
                      targets: Set(), failed: Set(), got: Set(), closedStale: closedStale, later: Set(),
                      greetFailed: greetFailedSocks }
    val w = settle(w0, failing, rejecting, now)
    all {
      sockets.get(s).phase == RtUnused,
      sockets' = w.sk, storedAlarm' = w.alarm, attempts' = w.attempts, handled' = w.handled,
      storedKeys' = w.keys, recentKeys' = recentKeys, everAccepted' = everAccepted,
      everPublished' = everPublished, wrongSuppress' = wrongSuppress, silentLoss' = silentLoss,
      conflictTold' = conflictTold, legacyTold' = legacyTold,
      redelivered' = redelivered, suppressed' = suppressed, reaccepted' = reaccepted,
      syncChangedKeys' = (syncChangedKeys or w.keys != storedKeys),
      stepTargets' = Set(), stepFailed' = w.failed, stepGot' = Set(), closedStale' = w.closedStale,
      unsettled' = (unsettled or fx(w.room).length() > 0),
      roundDiverged' = (roundDiverged or w != settleSteps(w0, failing, rejecting, now)),
      alarmWakes' = alarmWakes,
      wokeWithSockets' = (wokeWithSockets or (not(awake) and openSockets.size() > 0)),
      greetFailedSocks' = w.greetFailed,
      syncChangedAlarm' = syncChangedAlarm,
      rearmedEmpty' = rearmedEmpty,
      awake' = true,
      mem' = w.sk.keys().filter(x => w.sk.get(x).phase == RtOpen),
      now' = now,
      pending' = pending.union(w.later),
    }
  }

  // RPC stub.broadcast(message, { uid / excludes }) -> the subset it targets
  action publish: bool = {
    nondet target = SOCKETS.powerset().oneOf()
    all { handle(Published(target), Unknown, KeysUnknown, false), now' = now, pending' = pending }
  }

  // stub.broadcast(message, { idempotencyKey }): digests the message, awaits ctx.storage.get
  // (the input gate stays closed), then dispatches. A runtime retry of a call that already
  // ran is the same action again with the same key and message; the same key with another
  // message is a conflict (an earlier caller, or an attacker, claimed the key).
  action publishOnce: bool = {
    nondet target = SOCKETS.powerset().oneOf()
    nondet key = KEYS.oneOf()
    nondet msg = MSGS.oneOf()
    all {
      handle(PublishedOnce({ target: target, key: key, msg: msg }), Unknown, KeysStored(storedKeys), false),
      now' = now, pending' = pending,
    }
  }

  // webSocketMessage (the auto-response ping never reaches it)
  action clientFrame: bool = {
    nondet s = SOCKETS.oneOf()
    all { sockets.get(s).phase == RtOpen, handle(ClientMsg(s), Unknown, KeysUnknown, false), now' = now, pending' = pending }
  }

  // runtime delivers webSocketClose / webSocketError
  action deliver: bool = {
    nondet ev = pending.oneOf()
    all {
      pending.size() > 0,
      handle(match ev {
        | EvClose(s) => PeerClosed(s)
        | EvError(s) => Errored(s)
        | EvGreetFailed(s) => GreetFailed(s)
      }, Unknown, KeysUnknown, false),
      now' = now,
      pending' = pending.exclude(Set(ev)),
    }
  }

  // alarm(): the stored alarm is consumed before the handler runs
  action fireAlarm: bool = all {
    match storedAlarm { | Armed(at) => now >= at | _ => false },
    handle(AlarmFired, NoAlarm, KeysUnknown, true),
    now' = now,
    pending' = pending,
  }

  // ---- environment-only actions (no handler runs)

  action envOnly(sk: int -> RtSock, p: Set[RtEvent]): bool = all {
    sockets' = sk, pending' = p, storedAlarm' = storedAlarm, now' = now, awake' = awake, mem' = mem,
    keepGhosts,
  }

  action ping: bool = {
    nondet s = SOCKETS.oneOf()
    all { sockets.get(s).phase == RtOpen, envOnly(sockets.set(s, { ...sockets.get(s), lastPong: now }), pending) }
  }

  action peerClose: bool = {
    nondet s = SOCKETS.oneOf()
    all { sockets.get(s).phase == RtOpen, envOnly(setRt(sockets, s, RtPeerClosing), pending.union(Set(EvClose(s)))) }
  }

  action socketError: bool = {
    nondet s = SOCKETS.oneOf()
    all { sockets.get(s).phase == RtOpen, envOnly(setRt(sockets, s, RtErrored), pending.union(Set(EvError(s)))) }
  }

  // the peer acknowledges a server-initiated close; the runtime then calls webSocketClose
  action peerAck: bool = {
    nondet s = SOCKETS.oneOf()
    all { sockets.get(s).phase == RtServerClosing, envOnly(setRt(sockets, s, RtDone), pending.union(Set(EvClose(s)))) }
  }

  // time cannot pass an armed alarm's deadline: the alarm fires on time
  action tick: bool = all {
    now < MAX_TIME,
    match storedAlarm { | Armed(at) => now < at | _ => true },
    sockets' = sockets, pending' = pending, storedAlarm' = storedAlarm, awake' = awake, mem' = mem,
    now' = now + 1,
    keepGhosts,
  }

  action hibernate: bool = all {
    awake,
    pending.size() == 0,
    sockets' = sockets, pending' = pending, storedAlarm' = storedAlarm, now' = now,
    awake' = false,
    mem' = Set(),
    keepGhosts,
  }

  // storage written by an earlier version may hold a plain key (a legacy entry)
  action init = {
    nondet seed = Set(noKeys, [{ key: 1, msg: LEGACY_MSG }]).oneOf()
    all {
    sockets' = SOCKETS.mapBy(_ => { phase: RtUnused, connectedAt: 0, lastPong: 0 }),
    storedAlarm' = NoAlarm,
    now' = 0,
    pending' = Set(),
    awake' = true,
    mem' = Set(),
    attempts' = List(),
    handled' = Set(),
    stepTargets' = Set(),
    stepFailed' = Set(),
    stepGot' = Set(),
    closedStale' = Set(),
    alarmWakes' = 0,
    wokeWithSockets' = false,
    unsettled' = false,
    roundDiverged' = false,
    greetFailedSocks' = Set(),
    syncChangedAlarm' = false,
    rearmedEmpty' = false,
    storedKeys' = seed,
    recentKeys' = seed,
    everAccepted' = Set(),
    everPublished' = Set(),
    wrongSuppress' = false,
    silentLoss' = false,
    conflictTold' = false,
    legacyTold' = false,
    redelivered' = false,
    suppressed' = false,
    reaccepted' = false,
    syncChangedKeys' = false,
    }
  }

  action step = any {
    connect, publish, publishOnce, clientFrame, deliver, fireAlarm,
    ping, peerClose, socketError, peerAck, tick, hibernate,
  }

  // ---------------------------------------------------------------- properties

  val openSockets: Set[int] = SOCKETS.filter(s => sockets.get(s).phase == RtOpen)

  val ignoreNoClientFrames: bool =
    CLIENT_MODE == "ignore" implies attempts.foldl(true, (ok, a) => ok and a.origin == Server)

  val failedSendNoStarve: bool = stepTargets.exclude(stepFailed).subseteq(stepGot)

  val noSendToClosed: bool = attempts.foldl(true, (ok, a) => ok and a.rtOpen and not(a.handled))

  // #24: a peer close and a webSocketError are answered with a close (reply / 1011)
  val peerClosesAnswered: bool =
    pending.size() == 0 implies
      SOCKETS.forall(s => sockets.get(s).phase != RtPeerClosing and sockets.get(s).phase != RtErrored)

  // #24: a socket whose send failed is closed (1011) in the same handler step
  val failedSendClosed: bool = stepFailed.forall(s => sockets.get(s).phase != RtOpen)

  // #26: a socket whose onConnect threw or rejected is closed once that event is handled
  val greetFailureCloses: bool =
    pending.size() == 0 implies greetFailedSocks.intersect(openSockets).size() == 0

  // a handler that only knows the alarm as Unknown (every sync handler) neither sets nor
  // deletes it: a subclass's alarm survives a broadcast to an empty room or the last close
  val syncLeavesAlarm: bool = not(syncChangedAlarm)

  // an alarm firing on an empty room does not re-arm: an empty room wakes at most once
  val noRearmWhenEmpty: bool = not(rearmedEmpty)

  // a broadcast whose idempotency key is among the newest MAX_KEYS accepted keys delivers
  // nothing: a retried keyed broadcast is delivered once (while the key is in the window)
  val onceDelivered: bool = not(redelivered)

  // a handler that never read the keys (every handler but a keyed broadcast) never writes
  // them: a whole-list put from it would wipe the remembered keys
  val syncLeavesKeys: bool = not(syncChangedKeys)

  // a keyed broadcast is suppressed (neither published nor refused) only if an earlier
  // keyed broadcast published the same key with the same message: a key claimed first with
  // other content (or by an earlier version, message unknown) never drops a message silently
  val suppressOnlyDuplicates: bool = not(wrongSuppress)

  // a keyed broadcast that is not published and is not a duplicate of an earlier published
  // (key, message) rejects its call: a conflicting key never causes silent loss
  val conflictNeverSilent: bool = not(silentLoss)

  val staleBound: bool =
    MANAGE_ALARM implies openSockets.forall(s => now - lastSeenOf(sockets.get(s)) <= TIMEOUT + INTERVAL)

  val staleNeverReceives: bool = LAZY_SWEEP implies attempts.foldl(true, (ok, a) => ok and not(a.stale))

  val lazyNeverWakes: bool = STRATEGY == "lazy" implies alarmWakes == 0

  val settles: bool = not(unsettled)

  // settling in rounds is an optimisation only: the same world as one effect at a time
  val roundsMatchSteps: bool = not(roundDiverged)

  val safety: bool = and {
    ignoreNoClientFrames,
    failedSendNoStarve,
    noSendToClosed,
    peerClosesAnswered,
    failedSendClosed,
    greetFailureCloses,
    syncLeavesAlarm,
    noRearmWhenEmpty,
    onceDelivered,
    syncLeavesKeys,
    suppressOnlyDuplicates,
    conflictNeverSilent,
    staleBound,
    staleNeverReceives,
    lazyNeverWakes,
    settles,
    roundsMatchSteps,
  }

  // witnesses: violated by design
  val witnessFailWithDelivery: bool = not(stepFailed.size() > 0 and stepGot.size() > 0)
  val witnessStaleClosed: bool = closedStale.size() == 0
  val witnessWakeWithSockets: bool = not(wokeWithSockets)
  val witnessClientRelayed: bool = attempts.foldl(true, (ok, a) => ok and a.origin == Server)
  val witnessAlarmSendsToStale: bool = attempts.foldl(true, (ok, a) => ok and not(a.stale))
  val witnessLateGreetFailure: bool =
    pending.forall(e => match e { | EvGreetFailed(_) => false | _ => true })
  val witnessDuplicateSuppressed: bool = not(suppressed)
  val witnessKeyEvicted: bool = not(reaccepted)
  val witnessConflictRefused: bool = not(conflictTold)
  val witnessLegacyRefused: bool = not(legacyTold)
  val witnessLazyUnbounded: bool =
    openSockets.forall(s => now - lastSeenOf(sockets.get(s)) <= TIMEOUT + INTERVAL)
}

module correctRelayAlarm {
  import room(CLIENT_MODE = "relay", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "none").*
}

module correctIgnoreLazy {
  import room(CLIENT_MODE = "ignore", STRATEGY = "lazy", AUTO_CLOSE = true, BUG = "none").*
}

module correctIgnoreOff {
  import room(CLIENT_MODE = "ignore", STRATEGY = "alarm", AUTO_CLOSE = false, BUG = "none").*
}

module bugRelay {
  import room(CLIENT_MODE = "ignore", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "legacyRelay").*
}

module bugSend {
  import room(CLIENT_MODE = "relay", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "abortOnThrow").*
}

module bugDeleteAlarm {
  import room(CLIENT_MODE = "relay", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "deleteOnIdle").*
}

module bugRearm {
  import room(CLIENT_MODE = "relay", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "rearmEmpty").*
}

module bugCloseReply {
  import room(CLIENT_MODE = "relay", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "noCloseReply").*
}

module bugSendNoClose {
  import room(CLIENT_MODE = "relay", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "noCloseOnFail").*
}

module bugGreetNoClose {
  import room(CLIENT_MODE = "relay", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "noCloseOnGreetFail").*
}

module bugFixedBound {
  import room(CLIENT_MODE = "relay", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "fixedBound").*
}

module bugOneStep {
  import room(CLIENT_MODE = "relay", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "oneStepPerEffect").*
}

module bugNoDedup {
  import room(CLIENT_MODE = "relay", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "noDedup").*
}

module bugNoRemember {
  import room(CLIENT_MODE = "relay", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "noRemember").*
}

module bugWipeKeys {
  import room(CLIENT_MODE = "relay", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "wipeKeys").*
}

module bugWholeRound {
  import room(CLIENT_MODE = "relay", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "wholeRound").*
}

module bugKeyOnly {
  import room(CLIENT_MODE = "relay", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "keyOnly").*
}

module bugLegacyDuplicate {
  import room(CLIENT_MODE = "relay", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "legacyDuplicate").*
}

module bugSwallowRefusal {
  import room(CLIENT_MODE = "relay", STRATEGY = "alarm", AUTO_CLOSE = true, BUG = "swallowRefusal").*
}

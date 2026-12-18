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
//   auto-response timestamps + storage alarm + now), applies one event, then runs
//   fx(room)[0] against the runtime, feeds its completion event back through
//   `transition`, and repeats until fx(room) is empty ("settles").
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
//   settles               every handler settles within bound(state) = 2 * fx(room).length
//                         steps, fx(room) taken right after its event (settle runs exactly
//                         that many steps, then fx(room) must be empty)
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
//   # witnesses (must be violated):
//   ... --main=correctRelayAlarm --invariant=<witnessFailWithDelivery|witnessStaleClosed|witnessWakeWithSockets|witnessClientRelayed|witnessAlarmSendsToStale|witnessLateGreetFailure>
//   ... --main=correctIgnoreLazy --invariant=<witnessStaleClosed|witnessLazyUnbounded>
//
// Results (2026-12-18, quint 0.35.0, --max-steps=30 --max-samples=10000 --seed=1):
//   safety: [ok] on correctRelayAlarm, correctIgnoreLazy, correctIgnoreOff
//           (every trace reaches 31 states: no deadlock); `settles` now runs settle for
//           exactly 2 * fx(room).length steps, so it holds only within that bound
//   bugFixedBound / bugOneStep: `settles` [violation] (a constant cap, or one step per
//           effect, is too small)
//   bug instances and all witnesses: [violation] as expected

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
  type CloseReason = PeerClose | Fault | Stale
  type ConnPhase = Greeting | Open | Closing(CloseReason)
  type Conn = { phase: ConnPhase, lastSeen: int }
  type Origin = Server | Client(int)
  type Delivery = { to: int, origin: Origin }
  type View = { conns: int -> Conn, outbox: List[Delivery], alarm: Alarm, now: int }
  type Room = Idle({ alarm: Alarm, now: int }) | Live(View)

  type Event =
    | Connected(int)
    | Greeted(int)
    | GreetFailed(int)
    | Published(Set[int])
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
  type Effect = Close(int) | Greet(int) | Send(Delivery) | SetAlarm(int) | DeleteAlarm

  pure def emptyOutbox: List[Delivery] = List()

  pure def view(r: Room): View = match r {
    | Idle(x) => { conns: Map(), outbox: emptyOutbox, alarm: x.alarm, now: x.now }
    | Live(v) => v
  }

  pure def toRoom(v: View): Room =
    if (v.conns.keys().size() == 0) Idle({ alarm: v.alarm, now: v.now }) else Live(v)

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

  pure def transition(r: Room, e: Event): Room = {
    val v = view(r)
    toRoom(match e {
      | Connected(s) => sweep({ ...v, conns: v.conns.put(s, { phase: Greeting, lastSeen: v.now }) })
      | Greeted(s) => setPhaseIf(v, s, Greeting, Open)
      // sync throw (phase Greeting) or a later rejection of onConnect's promise (phase Open)
      | GreetFailed(s) =>
          if (BUG == "noCloseOnGreetFail") setPhaseIf(v, s, Greeting, Open)
          else setPhaseIf(setPhaseIf(v, s, Greeting, Closing(Fault)), s, Open, Closing(Fault))
      | Published(target) => {
          val sv = sweep(v)
          enqueue(sv, openIds(sv).intersect(target), Server)
        }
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

  pure def fx(r: Room): List[Effect] = match r {
    // an empty room never touches the alarm; the bugs: delete it (the reviewed regression),
    // or re-arm it when the alarm fires on an empty room
    | Idle(x) =>
        if (MANAGE_ALARM and BUG == "deleteOnIdle" and x.alarm != NoAlarm) [DeleteAlarm]
        else if (MANAGE_ALARM and BUG == "rearmEmpty" and x.alarm == NoAlarm) [SetAlarm(x.now + INTERVAL)]
        else List()
    | Live(v) => {
        val closes = ids(v, isClosing).fold(List(), (l, s) => l.append(Close(s)))
        val greets = ids(v, c => c.phase == Greeting).fold(List(), (l, s) => l.append(Greet(s)))
        val sends = v.outbox.foldl(List(), (l, d) => l.append(Send(d)))
        val wantsAlarm = MANAGE_ALARM and v.alarm == NoAlarm and ids(v, c => not(isClosing(c))).size() > 0
        val alarms = if (wantsAlarm) [SetAlarm(v.now + INTERVAL)] else List()
        closes.concat(greets).concat(sends).concat(alarms)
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
  var greetFailedSocks: Set[int]    // sockets whose onConnect threw or rejected
  var syncChangedAlarm: bool        // a handler that only knows the alarm as Unknown changed it
  var rearmedEmpty: bool            // alarm() left an alarm stored with no open socket

  pure def lastSeenOf(k: RtSock): int = max(k.connectedAt, k.lastPong)

  pure def rebuild(sk: int -> RtSock, a: Alarm, t: int): Room =
    toRoom({
      conns: sk.keys().filter(s => sk.get(s).phase == RtOpen)
        .mapBy(s => { phase: Open, lastSeen: lastSeenOf(sk.get(s)) }),
      outbox: emptyOutbox,
      alarm: a,
      now: t,
    })

  type World = {
    room: Room, sk: int -> RtSock, alarm: Alarm,
    attempts: List[Attempt], handled: Set[int],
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

  pure def settle(w: World, failing: Set[int], rejecting: Set[int], t: int): World =
    range(0, settleBound(w.room)).foldl(w, (acc, _) => {
      val effs = fx(acc.room)
      if (effs.length() == 0) acc else runEffect(acc, effs.head(), failing, rejecting, t)
    })

  pure def targetsOf(r: Room): Set[int] = view(r).outbox.foldl(Set(), (acc, d) => acc.union(Set(d.to)))

  // one handler invocation: rebuild -> transition(event) -> settle.
  // `alarmBefore` is what the handler can know about the stored alarm (Unknown in
  // sync handlers, NoAlarm inside alarm(), the stored value in async createRoom).
  action handle(ev: Event, alarmBefore: Alarm, isAlarm: bool): bool = {
    nondet failing = SOCKETS.powerset().oneOf()
    val r1 = transition(rebuild(sockets, alarmBefore, now), ev)
    val w0: World = {
      room: r1, sk: sockets, alarm: if (isAlarm) NoAlarm else storedAlarm, attempts: attempts,
      handled: match ev {
        | PeerClosed(s) => handled.union(Set(s))
        | Errored(s) => handled.union(Set(s))
        | _ => handled
      },
      targets: targetsOf(r1), failed: Set(), got: Set(), closedStale: closedStale, later: Set(),
      greetFailed: match ev {
        | GreetFailed(s) => greetFailedSocks.union(Set(s))
        | _ => greetFailedSocks
      },
    }
    val w = settle(w0, failing, Set(), now)
    val openNow = sockets.keys().filter(s => sockets.get(s).phase == RtOpen)
    val openAfter = w.sk.keys().filter(s => w.sk.get(s).phase == RtOpen)
    all {
      sockets' = w.sk,
      storedAlarm' = w.alarm,
      attempts' = w.attempts,
      handled' = w.handled,
      stepTargets' = w.targets,
      stepFailed' = w.failed,
      stepGot' = w.got,
      closedStale' = w.closedStale,
      unsettled' = (unsettled or fx(w.room).length() > 0),
      alarmWakes' = if (isAlarm) alarmWakes + 1 else alarmWakes,
      wokeWithSockets' = (wokeWithSockets or (not(awake) and openNow.size() > 0)),
      greetFailedSocks' = w.greetFailed,
      syncChangedAlarm' = (syncChangedAlarm or (alarmBefore == Unknown and w.alarm != storedAlarm)),
      rearmedEmpty' = (rearmedEmpty or (isAlarm and w.alarm != NoAlarm and openAfter.size() == 0)),
      awake' = true,
      mem' = openAfter,
    }
  }

  action keepGhosts: bool = all {
    attempts' = attempts, handled' = handled, stepTargets' = Set(), stepFailed' = Set(),
    stepGot' = Set(), closedStale' = closedStale, alarmWakes' = alarmWakes,
    wokeWithSockets' = wokeWithSockets, unsettled' = unsettled,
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
    val r1 = transition(rebuild(sk1, storedAlarm, now), Connected(s))
    val w = settle({ room: r1, sk: sk1, alarm: storedAlarm, attempts: attempts, handled: handled,
                     targets: Set(), failed: Set(), got: Set(), closedStale: closedStale, later: Set(),
                     greetFailed: greetFailedSocks },
                   failing, rejecting, now)
    all {
      sockets.get(s).phase == RtUnused,
      sockets' = w.sk, storedAlarm' = w.alarm, attempts' = w.attempts, handled' = w.handled,
      stepTargets' = Set(), stepFailed' = w.failed, stepGot' = Set(), closedStale' = w.closedStale,
      unsettled' = (unsettled or fx(w.room).length() > 0),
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
    all { handle(Published(target), Unknown, false), now' = now, pending' = pending }
  }

  // webSocketMessage (the auto-response ping never reaches it)
  action clientFrame: bool = {
    nondet s = SOCKETS.oneOf()
    all { sockets.get(s).phase == RtOpen, handle(ClientMsg(s), Unknown, false), now' = now, pending' = pending }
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
      }, Unknown, false),
      now' = now,
      pending' = pending.exclude(Set(ev)),
    }
  }

  // alarm(): the stored alarm is consumed before the handler runs
  action fireAlarm: bool = all {
    match storedAlarm { | Armed(at) => now >= at | _ => false },
    handle(AlarmFired, NoAlarm, true),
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

  action init = all {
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
    greetFailedSocks' = Set(),
    syncChangedAlarm' = false,
    rearmedEmpty' = false,
  }

  action step = any {
    connect, publish, clientFrame, deliver, fireAlarm,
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

  val staleBound: bool =
    MANAGE_ALARM implies openSockets.forall(s => now - lastSeenOf(sockets.get(s)) <= TIMEOUT + INTERVAL)

  val staleNeverReceives: bool = LAZY_SWEEP implies attempts.foldl(true, (ok, a) => ok and not(a.stale))

  val lazyNeverWakes: bool = STRATEGY == "lazy" implies alarmWakes == 0

  val settles: bool = not(unsettled)

  val safety: bool = and {
    ignoreNoClientFrames,
    failedSendNoStarve,
    noSendToClosed,
    peerClosesAnswered,
    failedSendClosed,
    greetFailureCloses,
    syncLeavesAlarm,
    noRearmWhenEmpty,
    staleBound,
    staleNeverReceives,
    lazyNeverWakes,
    settles,
  }

  // witnesses: violated by design
  val witnessFailWithDelivery: bool = not(stepFailed.size() > 0 and stepGot.size() > 0)
  val witnessStaleClosed: bool = closedStale.size() == 0
  val witnessWakeWithSockets: bool = not(wokeWithSockets)
  val witnessClientRelayed: bool = attempts.foldl(true, (ok, a) => ok and a.origin == Server)
  val witnessAlarmSendsToStale: bool = attempts.foldl(true, (ok, a) => ok and not(a.stale))
  val witnessLateGreetFailure: bool =
    pending.forall(e => match e { | EvGreetFailed(_) => false | _ => true })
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

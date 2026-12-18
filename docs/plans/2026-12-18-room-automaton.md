# Room automaton: plan for #22–#27

Branch: `feat/room-automaton`. Spec: `specs/room.qnt` (run with `pnpm spec:check`).

This plan rewrites `BroadcastMessage` so that the room is a finite automaton: a pure
`transition` / `fx` core with table tests, and a thin driver that maps effects onto `ctx`.
The issues #22–#26 then each become a few rows in the transition table plus an option.
#27 (tooling) comes first because mutation testing needs vitest 5.

> **Amendment (review).** The room no longer deletes the alarm: `fx(idle)` is `[]`, and the
> `deleteAlarm` effect and `alarmDeleted` event are gone. Every sync handler only knows the
> alarm as `unknown`, so deleting on `idle` removed a subclass's alarm on a broadcast to an
> empty room. As on `main`, the next `alarm()` on an empty room closes nothing and does not
> re-arm. The settle bound is `2 * fx(room).length`. In the spec, `noAlarmWhenEmpty` /
> `bugAlarm` are replaced by `syncLeavesAlarm` / `bugDeleteAlarm` and `noRearmWhenEmpty` /
> `bugRearm`, the bug flags became one `BUG` constant, and `peerClosesAnswered`,
> `failedSendClosed` and `greetFailureCloses` were added. The sections below keep the
> original plan.

## 1. Design rules (apply to every task)

- **State is a discriminated union.** `transition(state, event) => state` is pure and
  exhaustive. It switches on `state.kind` and on `event.kind`, writes the never check inline
  as `const _exhaustive: never = x`, and returns the same state explicitly for every pair it
  does not handle.
- **`fx(state) => Effect[]` alone decides behaviour.** Effects are data derived from the state
  alone. An effect that must run once is encoded in the state: a delivery stays in `outbox`
  until its `sent` / `sendFailed` event, a conn stays `closing` until `closeDone`, and so on.
- **The DO holds no reducer-owned field.** Every handler rebuilds the room from
  `ctx.getWebSockets()`, attachments, `ctx.getWebSocketAutoResponseTimestamp`,
  `ctx.storage.getAlarm()` and `Date.now()`. It runs one event, then settles. The only
  remaining fields are configuration (`options`) and the Hono `app`.
- **The core is generic over an opaque socket handle `S`.** It has no `cloudflare:*` import,
  no clock and no randomness: `now` comes from the snapshot, and a generated uid comes on the
  event. Its tests are `*.unit.test.ts` (node project), so mutator never runs inside workerd.
- **TDD.** Write the failing table rows first. Then:
  - run `pnpm mutate` (mutator on the diff vs `origin/main`) and kill every survivor in
    `room-machine.ts`, which is a critical region;
  - run `pnpm spec:check` whenever the semantics of the machine change.

## 2. The automaton

### 2.1 Types (`src/broadcast-message.do/room-machine.ts`)

```ts
export type Data = string | ArrayBuffer;

// configuration: derived from BroadcastMessageOptions on every event (options stay mutable)
export type RoomConfig = {
  readonly clientMessages: 'relay' | 'ignore';                       // #22
  readonly autoClose:                                                 // #23
    | { readonly kind: 'off' }
    | { readonly kind: 'alarm'; readonly interval: number; readonly timeout: number }
    | { readonly kind: 'lazy'; readonly timeout: number };
};

export type CloseCause =
  | { readonly kind: 'peer'; readonly code: number; readonly reason: string } // reply (#24)
  | { readonly kind: 'fault' }                                               // 1011
  | { readonly kind: 'stale' };                                              // 1000 "idle timeout"

export type ConnPhase =
  | { readonly kind: 'greeting' }                 // onConnect pending (#26), run-once
  | { readonly kind: 'open' }
  | { readonly kind: 'closing'; readonly cause: CloseCause };

export type Conn<S> = {
  readonly socket: S;
  readonly uid: string;
  readonly lastSeenAt: number; // max(attachment.connectedAt, auto-response timestamp)
  readonly phase: ConnPhase;
};

export type Delivery<S> = { readonly socket: S; readonly data: Data };

// unknown: a synchronous handler cannot await storage.getAlarm() (see §2.4)
export type Alarm =
  | { readonly kind: 'none' }
  | { readonly kind: 'armed'; readonly at: number }
  | { readonly kind: 'unknown' };

export type Room<S> =
  | { readonly kind: 'idle'; readonly now: number; readonly alarm: Alarm }
  | {
      readonly kind: 'live';
      readonly now: number;
      readonly alarm: Alarm;
      readonly conns: readonly [Conn<S>, ...Conn<S>[]];
      readonly outbox: readonly Delivery<S>[];
    };

export type Target<S> = { readonly uid: readonly string[]; readonly excludes: readonly S[] };

export type RoomEvent<S> =
  | { readonly kind: 'connected'; readonly socket: S; readonly uid: string }
  | { readonly kind: 'greeted'; readonly socket: S }
  | { readonly kind: 'greetFailed'; readonly socket: S }
  | { readonly kind: 'published'; readonly data: Data; readonly target: Target<S> }
  | { readonly kind: 'clientMessage'; readonly socket: S; readonly data: Data }
  | { readonly kind: 'sent'; readonly socket: S }
  | { readonly kind: 'sendFailed'; readonly socket: S }
  | { readonly kind: 'peerClosed'; readonly socket: S; readonly code: number; readonly reason: string }
  | { readonly kind: 'errored'; readonly socket: S }
  | { readonly kind: 'closeDone'; readonly socket: S }
  | { readonly kind: 'alarmFired' }
  | { readonly kind: 'alarmSet'; readonly at: number }
  | { readonly kind: 'alarmDeleted' };

export type RoomEffect<S> =
  | { readonly kind: 'close'; readonly socket: S; readonly code: number; readonly reason: string }
  | { readonly kind: 'greet'; readonly socket: S }
  | { readonly kind: 'send'; readonly socket: S; readonly data: Data }
  | { readonly kind: 'setAlarm'; readonly at: number }
  | { readonly kind: 'deleteAlarm' };

// what survives hibernation, read by the driver
export type Snapshot<S> = {
  readonly now: number;
  readonly alarm: number | null | 'unknown';
  readonly sockets: readonly {
    readonly socket: S;
    readonly open: boolean;                 // readyState === WebSocket.OPEN
    readonly uid: string;
    readonly connectedAt: number;
    readonly autoResponseAt: number | null;
  }[];
};
```

Pure functions, all exported for table tests:

| function | role |
|---|---|
| `toRoomConfig(options: BroadcastMessageOptions): RoomConfig` | defaults: `clientMessages: 'relay'`, `autoClose: true`, `autoCloseStrategy: 'alarm'`, `interval: 30_000`, `timeout: 60_000` |
| `rebuild<S>(snap: Snapshot<S>): Room<S>` | only `open` sockets become conns (phase `open`); no sockets → `idle` |
| `isStale(conn, now, timeout): boolean` | `now - lastSeenAt >= timeout` (same boundary as today's `isAliveSocket`) |
| `closeFrame(cause): { code; reason }` | `peer`: echo the code, but map 1005/1006/1015 and anything outside 1000–4999 to 1000; `fault` → 1011; `stale` → 1000 `"idle timeout"` |
| `createRoomMachine(config) => { transition, fx }` | the automaton, closed over the configuration |

### 2.2 `transition` (one row per pair; the full table is the test)

| event | from `idle` | from `live` |
|---|---|---|
| `connected` | `live` with one `greeting` conn (`lastSeenAt = now`), after the lazy sweep | add or replace the conn as `greeting`, after the lazy sweep |
| `greeted` | same | `greeting` → `open`; any other phase: same |
| `greetFailed` | same | `greeting` or `open` → `closing(fault)` (a sync throw, or a later rejection of `onConnect`'s promise); `closing`: same |
| `published` | same | lazy sweep, then enqueue one delivery per `open` conn matching `target` (`uid` filter if non-empty, `excludes` by identity) |
| `clientMessage` | same | lazy sweep; `relay`: enqueue to every `open` conn (sender included, as today); `ignore`: no enqueue |
| `sent` | same | remove the first delivery to that socket |
| `sendFailed` | same | conn → `closing(fault)`; drop its deliveries; the other deliveries stay (#24) |
| `peerClosed` | `live` with that socket `closing(peer code, reason)` (upsert: the rebuilt room may not contain it) | upsert `closing(peer …)`; drop its deliveries |
| `errored` | upsert `closing(fault)` | upsert `closing(fault)`; drop its deliveries |
| `closeDone` | same | remove the conn; if none are left → `idle` (keeping `alarm`) |
| `alarmFired` | same | `autoClose.kind === 'alarm'`: stale `open` conns → `closing(stale)`; otherwise same |
| `alarmSet` / `alarmDeleted` | `alarm` ← `armed(at)` / `none` | same, on `live` |

The *lazy sweep* applies only when `autoClose.kind === 'lazy'`: stale `open` conns become
`closing(stale)` before anything is enqueued.

### 2.3 `fx` (a function of the state only, in this order)

- `idle`: `[deleteAlarm]` if `autoClose.kind === 'alarm'` and `alarm.kind !== 'none'`
  (`armed` or `unknown`); else `[]`.
- `live`, in this order:
  1. `close` for every `closing` conn (with `closeFrame(cause)`)
  2. `greet` for every `greeting` conn
  3. `send` for every outbox entry, in order
  4. `setAlarm(now + interval)` if `autoClose.kind === 'alarm'`, `alarm.kind === 'none'`
     and some conn is not `closing`

Each effect has a completion event that removes it from the next `fx`:

| effect | completion event |
|---|---|
| `close` | `closeDone` |
| `greet` | `greeted` / `greetFailed` |
| `send` | `sent` / `sendFailed` |
| `setAlarm` | `alarmSet` |
| `deleteAlarm` | `alarmDeleted` |

Hence the room **settles**: every completion event strictly shrinks the pending work. A
table test asserts it for every row: drive `fx`/`transition` with a fake runner until `fx`
is `[]`, within N steps.

With `autoClose: false` or `'lazy'`, the library never touches the alarm, so a subclass's
own alarms keep working as they do today.

### 2.4 Driver (`src/broadcast-message.do/index.ts`)

```ts
private room(): RoomMachine<WebSocket> { return createRoomMachine(toRoomConfig(this.options)); }
private snapshot(alarm: Alarm): Snapshot<WebSocket> // ctx.getWebSockets() + deserializeAttachment()
                                                    // + getWebSocketAutoResponseTimestamp + Date.now()
private dispatch(event: RoomEvent<WebSocket>, alarm: Alarm): void
// ONE synchronous loop, used by every handler; nothing is awaited between rebuild and settle:
//   let room = transition(rebuild(snapshot(alarm)), event);
//   const bound = 2 * fx(room).length;   // sized to the room, never a constant (§5.5)
//   for (let i = 0; i < bound; i++) { const [e] = fx(room); if (!e) return; room = transition(room, run(e)); }
//   throw new RoomDidNotSettleError(bound);   // caught and logged by dispatch
```

What each handler knows about the alarm before it calls `dispatch`:

| handler | `alarm` argument |
|---|---|
| `createRoom` (async) | `await ctx.storage.getAlarm()`, then `acceptWebSocket` + `serializeAttachment`, then `dispatch(connected)`. Storage I/O holds the input gate, so no other event interleaves. |
| `alarm()` (async) | `{ kind: 'none' }`: the alarm is consumed before `alarm()` runs |
| `broadcast`, `webSocketMessage`, `webSocketClose`, `webSocketError` (sync) | `{ kind: 'unknown' }` |

Mapping effects to `ctx`:

| effect | driver | completion event |
|---|---|---|
| `send` | `try { ws.send(data) }` | `sent`, or `sendFailed` on throw |
| `close` | `try { ws.close(code, reason) } catch {}` | always `closeDone` |
| `greet` | `const r = this.onConnect(ws, attachment)`, **called, not awaited** | `greeted`, or `greetFailed` on a sync throw. If `r` is a promise, `r.catch(() => this.dispatch({ kind: 'greetFailed', socket: ws }, { kind: 'unknown' }))` delivers a later rejection as its own event (`greetFailed` also closes an `open` conn, §2.2). |
| `setAlarm` | `ctx.storage.setAlarm(at)`, not awaited; rejection caught and logged | `alarmSet` |
| `deleteAlarm` | `ctx.storage.deleteAlarm()`, not awaited; rejection caught and logged | `alarmDeleted` |

**Why one sync loop.** `broadcast`, `webSocketMessage` and `webSocketClose` must stay
synchronous: subclasses override them with `void` return types (see the README), and an
`async` base would break those overrides at compile time. Awaiting `onConnect` inside the
loop would also break atomicity. A non-storage await (a `fetch`) opens the input gate, so
another handler could rebuild and act while the paused loop still holds a stale local
`room`. That is reducer state held across events, which the design forbids.

- Storage writes are issued without `await`. DO storage operations are ordered, and the
  output gate holds outgoing messages until they are durable, so the completion event is
  dispatched immediately.
- With `alarm: unknown`, `fx` never sets an alarm (`setAlarm` needs `none`). On `idle` it
  still issues `deleteAlarm`:
  - deleting an absent alarm is harmless;
  - this makes "no alarm while zero sockets" hold after the last socket closes in
    `webSocketClose` / `webSocketError` / a failed send (#23, #25).
- `greeting` exists only inside the `createRoom` dispatch. `rebuild` never produces it, so
  no durable copy is needed.

**Hibernation.** Constructor: `setWebSocketAutoResponse` only. The `sessions` loop and all
in-memory mirrors are removed.

**Public surface kept:**

- `options`, `AUTO_CLOSE`, `INTERVAL`, `TIMEOUT`, `REQUEST_RESPONSE_PAIR`
- `createRoom(roomId, uid?)`
- `broadcast(message, { uid, excludes }): void`
- `isAliveSocket(ws)`, implemented with `isStale`
- `webSocketMessage`, `webSocketClose`, `fetch`, `alarm`

New members:

- `webSocketError`
- `protected onConnect(ws, attachment): void | Promise<void>` (no-op)
- `protected get sessions(): Set<WebSocket>` (`@deprecated`, `new Set(ctx.getWebSockets())`)

### 2.5 Quint ↔ TypeScript

| `specs/room.qnt` | TypeScript |
|---|---|
| `Room = Idle \| Live`, `ConnPhase`, `CloseReason`, `Alarm = NoAlarm \| Armed \| Unknown` | `Room<S>`, `ConnPhase`, `CloseCause`, `Alarm` |
| `Event` constructors | `RoomEvent<S>` kinds (same names, camelCase) |
| `Effect` constructors | `RoomEffect<S>` kinds |
| `transition`, `fx`, `rebuild`, `sweep`, `isStale` | same names |
| `settle` + `runEffect` | driver loop + `run(effect)` |
| consts `CLIENT_MODE`, `STRATEGY`, `AUTO_CLOSE` | `RoomConfig.clientMessages`, `RoomConfig.autoClose.kind` |
| `bugRelay` / `bugSend` / `bugAlarm` | current code for #22 / #24 / #23 and #25 |

The spec abstracts away `uid` targeting (a nondeterministic target set), the payload and the
greet payload. Close codes are reduced to the cause.

## 3. Issue mapping and options

| issue | change | option / default | compat note |
|---|---|---|---|
| #27 | vitest 5.0.x, `@cloudflare/vitest-plugin` (codemod), Node 24 for dev/CI, drop `zod` + `@hono/zod-validator` in favour of `hono/validator` | none | Removing the validator keeps the `hono >=4.3.0` peer. `@hono/zod-validator@0.9` needs `hono >=4.11.2`. Only `uid` is parsed. Zero runtime deps after. |
| #25 | no `sessions` field; the state is rebuilt per event | none | `sessions` becomes a deprecated getter. A subclass that *redeclares* `protected sessions = new Set()` (the README example does) hits TS2610, so the README example is updated and this goes in the changeset. |
| #24 | `webSocketError` → `closing(fault)` → `close(1011)`; guarded `send`; a failed send closes that socket (1011) and delivery to others continues; `webSocketClose` replies `close(code, reason)` with normalized code, guarded | none (always on) | `broadcast` keeps returning `void` (a `number` return breaks `void` overrides). The delivered count is left for a follow-up issue. README: note compat date `2026-04-07` / `web_socket_auto_reply_to_close`. |
| #22 | `clientMessage` edge honours `clientMessages` | `clientMessages: 'relay' \| 'ignore'`, default `'relay'` | Relayed frames now go through the machine, not `this.broadcast()`. A subclass that overrides `broadcast` no longer sees relays; the changeset says so. README: RPC-only publish pattern. |
| #26 | `uid` optional: the route generates `crypto.randomUUID()` when absent (an empty `uid=` stays 400); `connected` → `greeting` → `greet` effect → `onConnect(ws, attachment)` | `onConnect` overridable, default no-op | `WebSocketAttachment.uid` stays `string` (no `null`), so the type is unchanged. A failing `onConnect` closes that socket with 1011. |
| #23 | `autoClose` gains a strategy: `'alarm'` (today) or `'lazy'` (no alarm, stale sockets closed on the next event). `idle` deletes the alarm. | `autoCloseStrategy: 'alarm' \| 'lazy'`, default `'alarm'` | README documents the trade-off. `'alarm'` wakes the DO every `interval` and bounds idle sockets by `timeout + interval`. `'lazy'` lets the DO hibernate and never delivers to a stale socket, but an idle room keeps stale sockets until the next event (spec witnesses `witnessAlarmSendsToStale`, `witnessLazyUnbounded`). |

## 4. Ordered task list

Each task:

- follows TDD (failing test first);
- ends with `pnpm lint && pnpm typecheck && pnpm test` green and `pnpm mutate` clean for
  `room-machine.ts`;
- runs `pnpm spec:check` if the machine's semantics changed;
- adds its own changeset;
- is one commit (or a small series).

| id | issue | files | tests |
|---|---|---|---|
| T0 | — | `specs/room.qnt`, `specs/check.sh`, this plan, `mutator.config.json`, `vitest.unit.config.ts`, `package.json` scripts (`mutate`, `spec:*`), `.gitignore` | `pnpm spec:check` (done; see §5) |
| T1 | #27 tooling | `.mise.toml` / new `.node-version` (Node 24); `.github/workflows/*.yml` (`node-version-file: .node-version`); `package.json` (`engines.node` relaxed to `>=18`, `vitest ~5.0.5`, `@cloudflare/vitest-plugin`, remove `@cloudflare/vitest-pool-workers`); `vitest.workspace.ts` → `vitest.config.ts` (projects: `vitest.unit.config.ts` + workers project) via `npx @cloudflare/codemods vitest:pool-workers-to-vitest-plugin`; `tsconfig.json` / `test/tsconfig.json` types | Existing unit + e2e suites green. Once `vitest.workspace.ts` is gone, `vitest run --config vitest.unit.config.ts` must run only `*.unit.test.ts`. Today vitest 2 still picks up the workspace file and runs the workerd suite too, so mutator's `vitestConfig` isolates nothing yet. Mutator smoke run: `npx mutator --include 'src/client/**'` completes. T0 check: `mutator` parses `mutator.config.json` and then crashes inside `@mizchi/mutator-vitest` on vitest 2.1.3 (`project.vite.environments` undefined), as expected. **Gate:** if e2e fails on vitest 5.0.x (workers-sdk#16850 affects 5.1), stop and report a blocker; do **not** fall back to vitest 4.1 silently (mutator-vitest peers `vitest ^5`). |
| T2 | #27 deps | `src/broadcast-message.do/app/index.ts`, `src/index.ts` (`hono/validator`), `package.json` (remove `zod`, `@hono/zod-validator`), README "Basic Usage" snippet | `app/app.e2e.test.ts`: the 4 existing cases. New: an `expectTypeOf` check that `hc<BroadcastMessageAppType>` still accepts `{ query: { uid }, param: { roomId } }`. Changeset: patch, "drop zod runtime deps". |
| T3 | core (#25 prep) | new `src/broadcast-message.do/room-machine.ts` (types, `toRoomConfig`, `rebuild`, `isStale`, `closeFrame`, `createRoomMachine`) with the core edges: `connected` (straight to `open` until T7), `published`, `clientMessage` (relay), `sent`, `peerClosed`, `closeDone`, `alarmFired` / `alarmSet` / `alarmDeleted`, plus explicit same-state rows | New `room-machine.unit.test.ts`: `transition` table (every `Room.kind` × `RoomEvent.kind`), `fx` table, `rebuild` table, `toRoomConfig` defaults, `isStale` boundary (`timeout - 1`, `timeout`), and a "settles" property over the table. Mutator: 100% on `room-machine.ts`. |
| T4 | #25 | `src/broadcast-message.do/index.ts` (driver: `snapshot`, `dispatch` (one sync loop), `run`, `RoomDidNotSettleError`; remove the `sessions` field, deprecated getter; `onStart` only sets auto-response), `internal.ts` (drop `sessions`), README "Protected Methods and Fields" + example | `broadcast-message.do.e2e.test.ts`: replace `instance.sessions` with `state.getWebSockets()`. New cases: (a) a fresh instance on the same id sees existing sockets, so state is rebuilt, not mirrored; (a′) pin the `readyState` assumption behind `rebuild`: after a peer close and after `webSocketError`, is the server socket's `readyState` still `OPEN` while `getWebSockets()` returns it? If not `CLOSING`/`CLOSED`, change `rebuild` (and the spec's `RtOpen` filter) before continuing; (b) the last socket closing via `webSocketClose` deletes the alarm; (c) `alarm()` with all sockets stale closes them and does not re-arm. Driver order test: one case asserting close → send → setAlarm order. Changeset: minor (deprecated `sessions`). |
| T5 | #24 | `room-machine.ts` (`sendFailed`, `errored` edges, `closeFrame` codes); `index.ts` (`webSocketError`, guarded `send` / `close`, close reply); README (compat date) | Table rows: `sendFailed` keeps the other deliveries; `errored` upsert on `idle`/`live`; `peerClosed` with 1005/1006/1015/999/5000 → 1000. e2e: a socket whose `send` throws (spy) does not stop delivery to a second socket, and is closed with 1011; `webSocketError` closes with 1011; `webSocketClose` calls `ws.close(code, reason)`, and a throwing `close` is swallowed. Verify in workerd which codes `ws.close` accepts (1011, 1000), and keep the result as a regression test. Changeset: patch. |
| T6 | #22 | `types.ts` (`clientMessages`), `room-machine.ts` (`toRoomConfig`, `clientMessage` ignore row), `index.ts` (`webSocketMessage` → `dispatch(clientMessage, unknown)`), README (option + RPC-only publish pattern) | Table: `clientMessage` × {relay, ignore} × {idle, live}. e2e: in ignore mode a client frame reaches no socket. Update the existing "handles WebSocket messages" case to assert delivery (send spy), not the `broadcast` spy. Changeset: minor. |
| T7 | #26 | `app/index.ts` (optional `uid`, generate `crypto.randomUUID()`; empty → 400), `src/index.ts`, `room-machine.ts` (`greeting` phase, `greeted` / `greetFailed`, `greet` effect), `index.ts` (`createRoom(roomId, uid?)`, `onConnect` called **not awaited** inside the loop; a rejected promise becomes a later `greetFailed` dispatch), README | Table: `connected` → `greeting`; `fx(greeting)` = `[greet]`; `greeted` row; `greetFailed` from `greeting` and from `open`. e2e: an `onConnect` returning a rejecting promise closes the socket with 1011 afterwards. `app.e2e.test.ts`: the missing-uid case changes from 400 to 101 with a generated uid; empty uid stays 400. e2e: an `onConnect` that sends `{"v":1}` is received by the client; a throwing `onConnect` closes with 1011. Changeset: minor. |
| T8 | #23 | `types.ts` (`autoCloseStrategy`), `room-machine.ts` (`autoClose.kind === 'lazy'` sweep in `connected` / `published` / `clientMessage`; `idle` → `deleteAlarm` only for `'alarm'`), README (trade-off section on `autoClose` / `interval`) | Table: the sweep rows for lazy; `alarmFired` is the same state under lazy/off; `fx(idle, armed)` × strategy. e2e: lazy mode sets no alarm on `createRoom`; a stale socket is closed on the next `broadcast` and receives nothing. `pnpm spec:check`. Changeset: minor. |
| T9 | all | README pass, `CHANGELOG` via changesets, final `pnpm spec:check`, `pnpm mutate`, `pnpm build` (check `dist/*.d.ts` keeps the public types) | Full suite. Close #22–#27 from the PR body. |

## 5. Spec status (T0)

Run on 2026-12-18 with quint 0.35.0, `--max-steps=30 --max-samples=10000 --seed=1`
(`bash specs/check.sh`, about 55 s):

```
expected   main               invariant                  got
ok         correctRelayAlarm  safety                     ok
ok         correctIgnoreLazy  safety                     ok
ok         correctIgnoreOff   safety                     ok
violation  bugRelay           ignoreNoClientFrames       violation
violation  bugSend            failedSendNoStarve         violation
violation  bugAlarm           noAlarmWhenEmpty           violation
violation  correctRelayAlarm  witnessFailWithDelivery    violation
violation  correctRelayAlarm  witnessStaleClosed         violation
violation  correctRelayAlarm  witnessWakeWithSockets     violation
violation  correctRelayAlarm  witnessClientRelayed       violation
violation  correctRelayAlarm  witnessAlarmSendsToStale   violation
violation  correctRelayAlarm  witnessLateGreetFailure    violation
violation  correctIgnoreLazy  witnessStaleClosed         violation
violation  correctIgnoreLazy  witnessLazyUnbounded       violation
```

Every `safety` trace reaches the full 31 states, so there is no deadlock. `quint run`
samples traces and does not enumerate them: "no violation" is evidence, not proof.

The spec models the sync-handler limitation: `publish`, `clientFrame` and `deliver`
rebuild with `Unknown` (§2.4), `fireAlarm` with `NoAlarm` (the alarm is consumed before
`alarm()` runs), and `connect` with the stored value. If T4 changes this, update `handle`
in the spec to match.

## 5.1 T3 + T4 as implemented (#25)

T3 and T4 landed together. Differences from §2 that later tasks build on:

- `RoomConfig` has only `autoClose` (`off` | `alarm`); `clientMessages` comes with T6, `lazy` with T8.
  `CloseCause` is only `stale`, `ConnPhase` only `open` | `closing`; T5/T7 add `peer`, `fault`, `greeting`.
- `peerClosed` **drops** the conn (no `close` reply) so that behaviour stays unchanged until T5, which
  turns it into the spec's `upsert closing(peer)` + normalized `closeFrame` + guarded `close`.
  `send` and `close` are unguarded in `run` until T5 (`sendFailed`).
- `lastSeenOf` is `autoResponseAt ?? connectedAt` (what `isAliveSocket` always did), not `max`: an
  existing e2e case mocks an auto-response older than `connectedAt`. Identical in production.
- `webSocketMessage` still calls `this.broadcast(message)`; the `clientMessage` row exists and is
  table-tested, but the driver uses it only from T6 (done: see §5.3).
- The driver loop is the pure `settle(room, machine, run, maxSteps = fx(room).length + 1)` in `room-machine.ts`;
  `dispatch` in `index.ts` is `settle(transition(rebuild(snapshot(alarm)), event), machine, run)`.
  The effect-order test is a unit test on `settle`. The bound is sized to the room (a fixed
  10 000 would cap a broadcast to a large room). Each step recomputes `fx` and `sent` copies the
  outbox, so one broadcast is O(n²): about 20 ms at 1 000 sockets, 0.4 s at 5 000, 1.6 s at
  10 000 and 21 s at 32 768 (node, unit bench). Needs a decision before release (see T5).
  **Resolved in §5.7:** settle runs in rounds and folds each round in one pass; O(n).
- The deprecated `sessions` getter keeps only `OPEN` sockets, like the old set.
- The config is built from the `AUTO_CLOSE` / `INTERVAL` / `TIMEOUT` getters, not `options`, so
  subclasses that override those getters keep working.
- Pinned in workerd (e2e): inside `webSocketClose` the socket is `CLOSING` and no longer listed by
  `getWebSockets()`; after a server `close()` it stays listed as `CLOSING`. `close()` throws for
  1005/1006/1015/999/5000 (input for T5's normalization).

## 5.2 T5 as implemented (#24)

- `CloseCause` gains `peer { code, reason }` and `fault`; `RoomEvent` gains `sendFailed` and `errored`.
- `peerClosed` / `errored` upsert the socket as `closing` from `idle` and `live`. The runtime no
  longer lists the socket inside `webSocketClose`, so the rebuilt room usually lacks it: the
  upserted conn gets `uid: ''` and `lastSeenAt: now` (a listed conn keeps its fields). Its
  deliveries are dropped.
- `sendFailed` marks a known conn `closing(fault)` and drops all its deliveries; the other
  deliveries stay. An unknown socket: same room (as in the spec).
- `closeFrame`: `fault` → 1011 `"internal error"`; `peer` echoes code and reason, but maps codes
  that workerd's `ws.close()` rejects to 1000. Probed in workerd (kept as an e2e table): it
  rejects < 1000, > 4999 and **1004**, 1005, 1006, 1015; it accepts 1016–2999. The plan's list
  missed 1004.
- `settle`'s default bound is `2 * fx(room).length` (it was `+ 1` while the room still deleted
  its alarm): `sendFailed` swaps its `send` for a `close`, so each send can cost two steps. The
  spec models this bound since §5.5; unit tests do too ("settles when every send fails", "two
  steps per send").
- `closeDone` still drops any delivery left for the socket (unreachable: a `closing` conn has none).
- Driver: `send` / `close` in `try`; `webSocketError` logs, then dispatches `errored`.
- `specs/room.qnt` already modelled #24 (`SendFailed`, `Errored`, `upsertClosing`, `closeRt`), so
  it is unchanged.
- The O(n²) settle cost noted in §5.1 is unchanged and still needs a decision before release
  (resolved in §5.7).

## 5.3 T6 as implemented (#22)

- `RoomConfig.clientMessages: 'relay' | 'ignore'`; `toRoomConfig` defaults it to `'relay'` independently of
  `autoClose` (one field, both branches).
- `live + clientMessage`: `relay` enqueues to every `open` conn (sender included, as before); `ignore`
  returns the same room. `idle + clientMessage` is the same room in both modes. The lazy sweep on this
  edge comes with T8.
- Driver: `webSocketMessage` dispatches `clientMessage` with alarm `unknown`; it no longer calls
  `this.broadcast()` (decision §6.4). The mode comes from a new `CLIENT_MESSAGES` getter, like the
  other options, so subclasses can override it.
- e2e: "handles WebSocket messages" is now a table over `undefined` / `relay` / `ignore` with send
  spies on two sockets (relay is the control for ignore), plus `broadcast()` still delivering in ignore
  mode and a real-socket case where a client frame reaches nobody.
- `specs/room.qnt` already modelled #22 (`CLIENT_MODE`, `RELAYS`, `ignoreNoClientFrames`), so it is
  unchanged.
- The 10 001-socket `settle` unit test gets a 60 s timeout: it exceeded vitest's 5 s default under
  mutator's instrumentation (O(n²), §5.1).

## 5.4 T8 as implemented (#23)

- `RoomConfig.autoClose` gains `{ kind: 'lazy'; timeout }` (no `interval`). `toRoomConfig` maps
  `autoClose: false` to `off` before it looks at `autoCloseStrategy`; any other strategy value is `alarm`.
- The sweep is a `Live → Live` helper in the machine: it returns the same room unless the strategy is
  lazy and some `open` conn is stale. `greeting` and `closing` conns are never swept. Swept conns
  lose their pending deliveries.
- `connected` inserts or replaces the conn as `greeting`, then sweeps (as the spec does). `published`
  and `clientMessage` sweep, then enqueue from the swept room; `clientMessage` in ignore mode
  returns the swept room. `idle + connected` does not sweep, because a lone greeting conn cannot be
  swept.
- `alarmFired` sweeps only when `autoClose.kind === 'alarm'` (it was `!== 'off'`, which would have
  let lazy sweep on a subclass's alarm). `fx(idle)` was already alarm-only, so under lazy the
  library never sets or deletes the alarm (tests: a subclass alarm survives the last close).
- Driver: an `AUTO_CLOSE_STRATEGY` getter (`?? 'alarm'`) like the others. `createRoom` still reads
  the alarm under lazy; the value is unused there.
- `specs/room.qnt` already modelled lazy (`LAZY_SWEEP`, `sweep`, `correctIgnoreLazy`), so it is
  unchanged. `pnpm spec:check` gives the same 14 verdicts.
- Mutator on the diff against `origin/main`: score 1.0 (435 killed, 1 timeout, 6 ignored, 0 gaps). The `alarm` and `off`
  negative-control rows keep `kind === 'lazy'` → `true` from surviving.

## 5.5 Settle bound scales with the room (security review)

- A review flagged a fixed 10 000-step cap, which would abort a broadcast mid-delivery in a room
  with more than 10 000 sockets. The branch already used `2 * fx(room).length`; this pins it.
- Unit: one broadcast to 12 000 sockets delivers to every socket with no `RoomDidNotSettleError`
  (replaces the 10 001 case, 60 s timeout). A table with a `run` that completes nothing shows the
  bound is read from `fx(room)`: `run` is called exactly `2 * fx(room).length` times, including a
  row whose bound is 12 000. With every send failing, n sends use exactly `2n` steps, so the
  factor 2 is tight.
- Driver: `dispatch` catches `RoomDidNotSettleError`, logs `durabcast: room did not settle` and
  returns; any other error is rethrown. Before, it escaped `broadcast()` (rejecting the caller's
  RPC), the WebSocket handlers, `alarm()` and `createRoom`. e2e covers each handler and an RPC
  `stub.broadcast()` with `run` stubbed to never complete.
- Spec: `settle` folds `2 * fx(room).length` steps instead of the fixed `MAX_EFFECTS = 24`, so
  `settles` now means "terminates within bound(state)". Two bug instances: `bugFixedBound` (a cap
  of 2 for a 3-socket room) and `bugOneStep` (`fx(room).length`) both violate `settles`.
  `pnpm spec:check`: 20 verdicts, all as expected.

## 5.6 Automatic retries: `retryable()` and `idempotencyKey`

- `broadcast(message, { idempotencyKey?, uid?, excludes? })`. The room state gains
  `recent: RecentKeys` on both variants: `unknown` (the handler did not read the keys) |
  `stored { keys }` | `unsaved { keys }` (oldest first, at most `MAX_RECENT_KEYS = 256`).
  `Snapshot.recent` carries it into `rebuild`.
- New event `publishedOnce { data, target, key }`: keys `unknown` → same room (the driver always
  reads them first); key among the keys → same room (no sweep, no delivery, no write); otherwise
  the key is appended (oldest evicted) as `unsaved` and, on `live`, the message is published as
  `published` does (lazy sweep, then enqueue). On `idle` the key is still remembered. New event
  `remembered`: `unsaved` → `stored`, otherwise the same room. Every other edge keeps `recent`.
- New effect `remember { keys }`, **first** in `fx` on both variants (so `fx(idle)` is no
  longer always `[]`): the driver issues `ctx.storage.put(RECENT_KEYS_STORAGE_KEY, keys)` without
  awaiting, before any send, so the output gate holds the sends and the RPC reply until the key
  is durable. The settle bound is unchanged: `remembered` removes `remember` and adds nothing.
- Driver: a keyed `broadcast` awaits `ctx.storage.get` (the input gate stays closed, as for
  `getAlarm()` in `createRoom`), then dispatches with `recent: stored`; every other handler
  passes `unknown`, so it never writes the keys. Without a key `broadcast` stays synchronous; the
  return type is `void | Promise<void>` so that `void` overrides still compile (decision, instead
  of a cache loaded in `blockConcurrencyWhile` or `ctx.storage.kv`, which needs SQLite-backed
  objects).
- `static { retryable(BroadcastMessage.prototype.broadcast) }` from `cloudflare:durable-objects`.
  The module exists from workerd `1.20260930.1` and `@cloudflare/workers-types`
  `5.20260930.1` (bisected); it does not depend on the compatibility date (e2e runs with
  `2024-07-18`). The dev Wrangler moved to `^4.171.0` so that `wrangler types` emits the module;
  the new types made `DurableObjectState` generic, so `ctx` is declared `DurableObjectState<{}>`.
  Pinned in e2e: after a marked `broadcast` on a stub, `fetch` on the same stub still runs
  (separate calls are separate RPC sessions). The test first called the unmarked
  `isAliveSocket(null)`, which threw inside the object; workerd reported that as an unhandled
  error and `vitest run` exited 1 although every test passed. No e2e call may throw inside the
  object; gate on the exit code, not on the pass count.
- Spec: `Keys = KeysUnknown | KeysStored | KeysUnsaved`, `PublishedOnce`, `Remembered`,
  `Remember`, a durable `storedKeys` (kept by `hibernate`), `KEYS = {1,2,3}` with
  `MAX_KEYS = 2` so eviction happens. Invariants `onceDelivered` (against a reference window
  `recentKeys`, not the room's own list) and `syncLeavesKeys`; bug instances `bugNoDedup`,
  `bugNoRemember` (`onceDelivered`) and `bugWipeKeys` (`syncLeavesKeys`); witnesses
  `witnessDuplicateSuppressed` and `witnessKeyEvicted`. `witnessLazyUnbounded` now needs about
  19 000 samples at seed 1, so `check.sh` runs it with 40 000. 25 verdicts, all as expected.
- Limitation (pinned in e2e, documented in README): keyed broadcasts started in the same turn
  inside the object all read the keys before either writes, so they are not deduplicated (and
  different keys can overwrite each other). Concurrent RPC calls are deduplicated (e2e), because
  each is its own event behind the input gate. The spec models only separate events.
- Mutator: 100 % on the diff (466 killed, 1 timeout, 6 accepted). `acceptKey` is a conditional
  rather than a switch: with a switch, `case 'unknown'` → `case ''` was an equivalent mutant (the
  `never` default returns the same value).

## 5.7 Review fixes: settle in rounds, key length cap

- **Settle in rounds.** `settle` computes `fx(room)` once, runs the effects in order, and folds
  their completion events with the machine's new `transitionAll(room, events)`, which equals
  `events.reduce(transition, room)` but applies each run of consecutive `sent` (or
  `closeDone`) events in one pass over the outbox (or the conns). A round ends early after a
  completion that is not `removesOnlyItsEffect` (`sendFailed`, `greetFailed`, or anything that
  is not a completion): those swap their effect for a close and can change the rest of `fx`
  (e.g. `[greet, setAlarm]` with a throwing `onConnect` sets no alarm). So the rounds are
  observably the same as one effect at a time. Tested as tables: `transitionAll` against the
  fold (hand rows and every transition row's round), and the lemma "a completion that
  `removesOnlyItsEffect` leaves `fx` minus its effect" along every settle run of the transition
  table. The bound still counts effects run (`2 * fx(room).length`), checked before each effect.
- `markClosing` and the lazy sweep take a `Set` of sockets (they were `includes` on arrays, O(n·k)
  when an alarm or a sweep closes k sockets at once).
- Cost: `fx` runs 3 times for a broadcast (the bound, one round, the settled check), so one
  broadcast to 16 000 sockets settles in a few ms (it was 5.7 s); an alarm or a lazy sweep that
  closes 16 000 sockets too. Pinned in unit tests (fx count, and < 500 ms for three 16 000-socket
  cases). Each failed send or greet still recomputes `fx` once (O(n) per failure).
- Spec: `settle` models rounds (a failed send or greet ends the round), `settleSteps` keeps the
  one-step reference, and the ghost `roundDiverged` compares the two worlds after every handler.
  Invariant `roundsMatchSteps` (in `safety`); bug `wholeRound` (the round does not end at a
  failure) violates it. 26 verdicts, all as expected.
- **Key length.** `MAX_IDEMPOTENCY_KEY_LENGTH = 128` (UTF-16 units): 256 keys × 128 units ×
  2 bytes = 64 KiB, under the 128 KiB value limit of a KV-backed object (Miniflare does not
  enforce it). `checkIdempotencyKey` throws `IdempotencyKeyTooLongError` (a `TypeError`);
  `broadcast` calls it before the storage read, so a longer key throws synchronously and
  nothing is sent or stored. Before, the put (not awaited) failed after the sends, only logged,
  and the keys silently stopped being remembered. The example Worker answers 400 to a longer
  `Idempotency-Key` header.

## 5.8 Security fix: idempotency key conflicts

Finding (medium, authorization): the example Worker passed the client's `Idempotency-Key`
header as the key, and the room dropped any repeat of a key silently, so a client could
pre-claim a key and suppress a later, different broadcast (denial of delivery).

- Each remembered key carries the SHA-256 digest of its message: `KeyEntry = string |
  { key, digest }`, which is also the storage format (a plain string is a key stored before
  digests). `RecentKeys.stored / unsaved` hold `entries`; `remember { entries }`.
- `publishedOnce { data, target, key, digest }`: the driver computes the digest
  (`message-digest.ts`, `crypto.subtle`, a one-byte tag `s` / `b` so text and binary with the
  same bytes differ) **before** the storage read, so the read and the dispatch stay one
  atomic step. `judge` gives `unread` (same room) | `fresh` (append, publish) | `duplicate`
  (same key and digest: same room) | `conflict` (same key, another digest, or a legacy plain
  key whose message is unknown).
- A conflict adds the key to `refusals` (new field on both variants; `rebuild` starts it
  empty) and nothing else: no sweep, no delivery, no write, so the first claim stays. `fx`
  emits `refuse { key }` first (no I/O); its completion `refused { key }` removes the first
  pending refusal of that key (`removesOnlyItsEffect`). `dispatch` returns the refused keys;
  a keyed `broadcast` then logs (`console.warn`) and rejects with
  `IdempotencyKeyConflictError` (`key`). Over RPC the error arrives as a plain `Error` whose
  message starts with the class name; `isIdempotencyKeyConflict` recognises both.
- Decision, legacy keys: a plain key stored by an earlier version is a conflict (loud), not a
  duplicate (silent) and not fresh (a second delivery): its message cannot be shown to be the
  same. A retry spanning the upgrade may see one rejection for a delivered message.
- Decision, digest scope: the message only, not the target (`uid` / `excludes`).
- Example Worker: `createWorker(authenticate)`. The key is
  `scopedIdempotencyKey(principal, Idempotency-Key)` = SHA-256 of
  `JSON.stringify([principal, requestId])` (no separator collision) when `authenticate`
  returns a principal, `crypto.randomUUID()` otherwise (the default export has no
  authentication, so the header is not used as a key). A conflict answers 409; a header over
  128 characters still answers 400.
- Size: 256 entries × (128 units × 2 bytes + 64-byte digest + 32 bytes object overhead) ≈
  88 KiB, under the 128 KiB value limit (pinned as arithmetic, and e2e puts a full window of
  128-unit non-Latin1 keys).
- Spec: `Entry = { key, msg }` (`LEGACY_MSG = 0`), `MSGS = {1, 2}`, an initial legacy entry
  chosen nondeterministically, `Refuse` / `Refused`, `refusals` in the room. Invariants
  `suppressOnlyDuplicates` (a keyed broadcast neither published nor refused had its (key,
  message) published before: ghost `everPublished`) and `conflictNeverSilent` (one not
  published and not such a duplicate rejects its call). Bugs `keyOnly` and
  `legacyDuplicate` violate the first; `swallowRefusal` (the driver resolves instead of
  rejecting) violates the second but keeps the first (checked `ok`, so the two are
  distinct). Witnesses `witnessConflictRefused`, `witnessLegacyRefused`. 33 verdicts, all as
  expected (seed 1; earlier sample counts still suffice).
- e2e: an RPC call that rejects inside the object makes workerd log an "uncaught exception"
  line, but `vitest run` exits 0 (checked over three runs), unlike the synchronous throw of
  §5.6. The race of the finding is pinned: three concurrent RPC calls with one key and
  different messages deliver exactly one, reject two, and store the winner's digest.
- Mutator: 100 % on the diff; `message-digest.ts` is included. Accepted: the `typeof entry
  !== 'string'` guard in `judge` (2 equivalent mutants: a string's `.digest` is undefined)
  and the new `never` defaults.

## 6. Open decisions for the user

1. **`sessions`.** A deprecated getter (TS2610 for subclasses that redeclare it) or plain
   removal. The plan picks the getter.
2. **`autoCloseStrategy` default.** The plan keeps `'alarm'` for compat. `'lazy'` is the
   better default for cost (#23); flipping it is a candidate for the next major.
3. **Stale close code.** Today `ws.close()` sends no code. The plan sends 1000
   `"idle timeout"`.
4. **Relays bypass `this.broadcast()`.** Client frames become a `clientMessage` event, not a
   `broadcast()` call. A subclass that overrides `broadcast` no longer sees relays, and the
   existing "handles WebSocket messages" e2e case is rewritten rather than kept.
5. **zod is dropped, not bumped to v4.** #27 / the task text say "bump zod to v4". The plan
   removes `zod` and `@hono/zod-validator` and uses `hono/validator`, which keeps the
   `hono >=4.3.0` peer. `@hono/zod-validator@0.9` would raise it to `>=4.11.2`.
6. **Node 24 for development.** Mutator requires Node >= 24, while the repo pins 22.18.0
   (`.mise.toml`, `engines`, and CI via `node-version-file: package.json`). T1 moves dev and
   CI to 24 and relaxes `engines`. Locally, `.mise.toml` is currently untrusted, so
   `pnpm exec` prints mise errors until `mise trust` is run.

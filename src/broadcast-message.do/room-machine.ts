// The room as a finite automaton (#25). Pure: no `cloudflare:*` import, no clock, no
// randomness. The socket handle `S` is opaque; the driver in `./index.ts` rebuilds the room
// from what survives hibernation on every event, feeds it one event and runs `fx` to a fixpoint.
// Model: specs/room.qnt.

import type { BroadcastMessageOptions } from './types';

export type Data = string | ArrayBuffer;

export const DEFAULT_INTERVAL = 30 * 1000;
export const DEFAULT_TIMEOUT = 60 * 1000;
// how many idempotency keys a room remembers (the newest ones): a retried keyed broadcast is
// delivered once while its key is among them
export const MAX_RECENT_KEYS = 256;
// the longest idempotency key broadcast accepts, in UTF-16 code units. The recent keys are put
// as one ctx.storage value (128 KiB at most on a key-value-backed object), and a string takes
// at most 2 bytes per unit there: MAX_RECENT_KEYS keys of this length stay within 64 KiB.
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

export class IdempotencyKeyTooLongError extends TypeError {
  constructor(readonly length: number) {
    super(`idempotencyKey is ${length} characters long; at most ${MAX_IDEMPOTENCY_KEY_LENGTH} are allowed`);
    this.name = 'IdempotencyKeyTooLongError';
  }
}

// broadcast's entry check, before any I/O: a longer key would let the stored list outgrow the
// storage value limit, and the put (not awaited) would then fail with only a log line.
export const checkIdempotencyKey = (key: string): string => {
  if (key.length > MAX_IDEMPOTENCY_KEY_LENGTH) throw new IdempotencyKeyTooLongError(key.length);
  return key;
};

export type RoomConfig = {
  readonly clientMessages: 'relay' | 'ignore'; // #22
  // #23: 'alarm' wakes the object every `interval` to close stale sockets; 'lazy' never sets
  // an alarm and closes them on the next connected / published / clientMessage instead
  readonly autoClose:
    | { readonly kind: 'off' }
    | { readonly kind: 'alarm'; readonly interval: number; readonly timeout: number }
    | { readonly kind: 'lazy'; readonly timeout: number };
};

export type CloseCause =
  | { readonly kind: 'peer'; readonly code: number; readonly reason: string } // reply to a peer close (#24)
  | { readonly kind: 'fault' } // webSocketError or a failed send (#24)
  | { readonly kind: 'stale' };

// greeting: accepted by createRoom, onConnect not yet run (#26). It exists only inside the
// createRoom dispatch: rebuild never produces it, so it needs no durable copy.
export type ConnPhase =
  | { readonly kind: 'greeting' }
  | { readonly kind: 'open' }
  | { readonly kind: 'closing'; readonly cause: CloseCause };

export type Conn<S> = {
  readonly socket: S;
  readonly uid: string;
  readonly lastSeenAt: number;
  readonly phase: ConnPhase;
};

export type Delivery<S> = { readonly socket: S; readonly data: Data };

// unknown: a synchronous handler cannot await ctx.storage.getAlarm()
export type Alarm =
  | { readonly kind: 'none' }
  | { readonly kind: 'armed'; readonly at: number }
  | { readonly kind: 'unknown' };

// The recently processed idempotency keys (broadcast's idempotencyKey), oldest first, at most
// MAX_RECENT_KEYS. They live in ctx.storage, so they survive hibernation and a new instance.
// unknown: the handler did not read them (only a keyed broadcast awaits the storage read);
// unsaved: a key was added and the `remember` effect (a put of the whole list) is pending.
export type RecentKeys =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'stored'; readonly keys: readonly string[] }
  | { readonly kind: 'unsaved'; readonly keys: readonly string[] };

export type Room<S> =
  | { readonly kind: 'idle'; readonly now: number; readonly alarm: Alarm; readonly recent: RecentKeys }
  | {
      readonly kind: 'live';
      readonly now: number;
      readonly alarm: Alarm;
      readonly recent: RecentKeys;
      readonly conns: readonly [Conn<S>, ...Conn<S>[]];
      readonly outbox: readonly Delivery<S>[];
    };

type Live<S> = Extract<Room<S>, { kind: 'live' }>;

export type Target<S> = { readonly uid: readonly string[]; readonly excludes: readonly S[] };

export type RoomEvent<S> =
  | { readonly kind: 'connected'; readonly socket: S; readonly uid: string }
  | { readonly kind: 'greeted'; readonly socket: S }
  | { readonly kind: 'greetFailed'; readonly socket: S } // a sync throw, or a later rejection
  | { readonly kind: 'published'; readonly data: Data; readonly target: Target<S> }
  // broadcast(message, { idempotencyKey }): published unless the key is among the recent keys
  | { readonly kind: 'publishedOnce'; readonly data: Data; readonly target: Target<S>; readonly key: string }
  | { readonly kind: 'remembered' }
  | { readonly kind: 'clientMessage'; readonly socket: S; readonly data: Data }
  | { readonly kind: 'sent'; readonly socket: S }
  | { readonly kind: 'sendFailed'; readonly socket: S }
  | { readonly kind: 'peerClosed'; readonly socket: S; readonly code: number; readonly reason: string }
  | { readonly kind: 'errored'; readonly socket: S }
  | { readonly kind: 'closeDone'; readonly socket: S }
  | { readonly kind: 'alarmFired' }
  | { readonly kind: 'alarmSet'; readonly at: number };

export type RoomEffect<S> =
  | { readonly kind: 'remember'; readonly keys: readonly string[] } // ctx.storage.put
  | { readonly kind: 'close'; readonly socket: S; readonly code: number; readonly reason: string }
  | { readonly kind: 'greet'; readonly socket: S } // call onConnect (#26)
  | { readonly kind: 'send'; readonly socket: S; readonly data: Data }
  | { readonly kind: 'setAlarm'; readonly at: number };

// what survives hibernation, read by the driver on every event
export type Snapshot<S> = {
  readonly now: number;
  readonly alarm: Alarm;
  readonly recent: RecentKeys;
  readonly sockets: readonly {
    readonly socket: S;
    readonly open: boolean; // readyState === WebSocket.OPEN
    readonly uid: string;
    readonly connectedAt: number;
    readonly autoResponseAt: number | null;
  }[];
};

export type RoomMachine<S> = {
  readonly transition: (room: Room<S>, event: RoomEvent<S>) => Room<S>;
  readonly fx: (room: Room<S>) => readonly RoomEffect<S>[];
};

const autoCloseOf = (
  options: Pick<BroadcastMessageOptions, 'autoClose' | 'autoCloseStrategy' | 'interval' | 'timeout'>,
): RoomConfig['autoClose'] => {
  if (options.autoClose === false) return { kind: 'off' };
  const timeout = options.timeout ?? DEFAULT_TIMEOUT;
  return options.autoCloseStrategy === 'lazy'
    ? { kind: 'lazy', timeout }
    : { kind: 'alarm', interval: options.interval ?? DEFAULT_INTERVAL, timeout };
};

export const toRoomConfig = (
  options: Pick<BroadcastMessageOptions, 'clientMessages' | 'autoClose' | 'autoCloseStrategy' | 'interval' | 'timeout'>,
): RoomConfig => ({
  clientMessages: options.clientMessages ?? 'relay',
  autoClose: autoCloseOf(options),
});

export const alarmOf = (stored: number | null): Alarm =>
  stored === null ? { kind: 'none' } : { kind: 'armed', at: stored };

// The last auto-response (ping) wins over the connection time, as isAliveSocket always did.
export const lastSeenOf = (socket: { readonly connectedAt: number; readonly autoResponseAt: number | null }): number =>
  socket.autoResponseAt ?? socket.connectedAt;

export const isStale = (conn: { readonly lastSeenAt: number }, now: number, timeout: number): boolean =>
  now - conn.lastSeenAt >= timeout;

// Codes ws.close() rejects in workerd (pinned in the e2e test): the runtime reports 1005 / 1006
// for a close without a status / an abnormal one, so they can reach webSocketClose.
const UNSENDABLE_CODES: readonly number[] = [1004, 1005, 1006, 1015];
const sendableCode = (code: number): number =>
  code < 1000 || code > 4999 || UNSENDABLE_CODES.includes(code) ? 1000 : code;

export const closeFrame = (cause: CloseCause): { readonly code: number; readonly reason: string } => {
  switch (cause.kind) {
    case 'peer':
      return { code: sendableCode(cause.code), reason: cause.reason };
    case 'fault':
      return { code: 1011, reason: 'internal error' };
    case 'stale':
      return { code: 1000, reason: 'idle timeout' };
    default: {
      const _exhaustive: never = cause;
      return _exhaustive;
    }
  }
};

type Base = { readonly now: number; readonly alarm: Alarm; readonly recent: RecentKeys };

const roomOf = <S>(base: Base, conns: readonly Conn<S>[], outbox: readonly Delivery<S>[]): Room<S> => {
  const [first, ...rest] = conns;
  if (first === undefined) return { kind: 'idle', now: base.now, alarm: base.alarm, recent: base.recent };
  return { kind: 'live', now: base.now, alarm: base.alarm, recent: base.recent, conns: [first, ...rest], outbox };
};

// A key among the recent keys (or keys that were not read): the same object, so the caller
// returns the same room. Otherwise the key is appended, the oldest evicted past MAX_RECENT_KEYS.
const acceptKey = (recent: RecentKeys, key: string): RecentKeys =>
  recent.kind === 'unknown' || recent.keys.includes(key)
    ? recent
    : { kind: 'unsaved', keys: [...recent.keys, key].slice(-MAX_RECENT_KEYS) };

const saved = (recent: RecentKeys): RecentKeys =>
  recent.kind === 'unsaved' ? { kind: 'stored', keys: recent.keys } : recent;

export const rebuild = <S>(snap: Snapshot<S>): Room<S> =>
  roomOf(
    snap,
    snap.sockets
      .filter((socket) => socket.open)
      .map((socket) => ({
        socket: socket.socket,
        uid: socket.uid,
        lastSeenAt: lastSeenOf(socket),
        phase: { kind: 'open' } as const,
      })),
    [],
  );

const isOpen = <S>(conn: Conn<S>): boolean => conn.phase.kind === 'open';

const enqueue = <S>(room: Live<S>, targets: readonly Conn<S>[], data: Data): Room<S> => ({
  ...room,
  outbox: [...room.outbox, ...targets.map((conn) => ({ socket: conn.socket, data }))],
});

const markClosing = <S>(room: Live<S>, closing: readonly S[], cause: CloseCause): Room<S> =>
  roomOf(
    room,
    room.conns.map((conn) => (closing.includes(conn.socket) ? { ...conn, phase: { kind: 'closing', cause } } : conn)),
    room.outbox.filter((delivery) => !closing.includes(delivery.socket)),
  );

// webSocketClose / webSocketError: the runtime no longer lists the socket, so the rebuilt room
// usually lacks it. It is (re)inserted as closing, so that fx still closes it (the reply).
const upsertClosing = <S>(
  base: Base,
  conns: readonly Conn<S>[],
  outbox: readonly Delivery<S>[],
  socket: S,
  cause: CloseCause,
): Room<S> => {
  const phase: ConnPhase = { kind: 'closing', cause };
  const known = conns.some((conn) => conn.socket === socket);
  return roomOf(
    base,
    known
      ? conns.map((conn) => (conn.socket === socket ? { ...conn, phase } : conn))
      : [...conns, { socket, uid: '', lastSeenAt: base.now, phase }],
    outbox.filter((delivery) => delivery.socket !== socket),
  );
};

const drop = <S>(room: Live<S>, socket: S): Room<S> =>
  roomOf(
    room,
    room.conns.filter((conn) => conn.socket !== socket),
    room.outbox.filter((delivery) => delivery.socket !== socket),
  );

const removeFirstDelivery = <S>(outbox: readonly Delivery<S>[], socket: S): readonly Delivery<S>[] => {
  const index = outbox.findIndex((delivery) => delivery.socket === socket);
  return index === -1 ? outbox : [...outbox.slice(0, index), ...outbox.slice(index + 1)];
};

export const createRoomMachine = <S>(config: RoomConfig): RoomMachine<S> => {
  const { autoClose, clientMessages } = config;

  // #23, lazy strategy only: stale open conns become closing(stale) and lose their pending
  // deliveries, before the event enqueues anything. A greeting conn is not swept (it is greeted
  // within the same dispatch), a closing one keeps its cause. Nothing stale: the same room.
  const sweep = (room: Live<S>): Live<S> => {
    if (autoClose.kind !== 'lazy') return room;
    const swept = room.conns
      .filter((conn) => isOpen(conn) && isStale(conn, room.now, autoClose.timeout))
      .map((conn) => conn.socket);
    if (swept.length === 0) return room;
    const close = (conn: Conn<S>): Conn<S> =>
      swept.includes(conn.socket) ? { ...conn, phase: { kind: 'closing', cause: { kind: 'stale' } } } : conn;
    const [first, ...rest] = room.conns;
    return {
      ...room,
      conns: [close(first), ...rest.map(close)],
      outbox: room.outbox.filter((delivery) => !swept.includes(delivery.socket)),
    };
  };

  const publish = (room: Live<S>, data: Data, target: Target<S>): Room<S> => {
    const { uid, excludes } = target;
    const swept = sweep(room);
    const targets = swept.conns.filter(
      (conn) => isOpen(conn) && (uid.length === 0 || uid.includes(conn.uid)) && !excludes.includes(conn.socket),
    );
    return enqueue(swept, targets, data);
  };

  const fromIdle = (room: Extract<Room<S>, { kind: 'idle' }>, event: RoomEvent<S>): Room<S> => {
    switch (event.kind) {
      case 'connected':
        return roomOf(
          room,
          [{ socket: event.socket, uid: event.uid, lastSeenAt: room.now, phase: { kind: 'greeting' } }],
          [],
        );
      case 'alarmSet':
        return { ...room, alarm: { kind: 'armed', at: event.at } };
      // an empty room has nobody to deliver to, but it still remembers the key, so that a
      // retry after someone connected delivers nothing either
      case 'publishedOnce': {
        const recent = acceptKey(room.recent, event.key);
        return recent === room.recent ? room : { ...room, recent };
      }
      case 'remembered': {
        const recent = saved(room.recent);
        return recent === room.recent ? room : { ...room, recent };
      }
      case 'peerClosed':
        return upsertClosing(room, [], [], event.socket, { kind: 'peer', code: event.code, reason: event.reason });
      case 'errored':
        return upsertClosing(room, [], [], event.socket, { kind: 'fault' });
      case 'greeted':
      case 'greetFailed':
      case 'published':
      case 'clientMessage':
      case 'sent':
      case 'sendFailed':
      case 'closeDone':
      case 'alarmFired':
        return room;
      default: {
        const _exhaustive: never = event;
        return _exhaustive;
      }
    }
  };

  const fromLive = (room: Live<S>, event: RoomEvent<S>): Room<S> => {
    switch (event.kind) {
      case 'connected': {
        const conn: Conn<S> = {
          socket: event.socket,
          uid: event.uid,
          lastSeenAt: room.now,
          phase: { kind: 'greeting' },
        };
        const known = room.conns.some((c) => c.socket === event.socket);
        const [first, ...rest] = room.conns;
        const replace = (c: Conn<S>): Conn<S> => (c.socket === event.socket ? conn : c);
        return sweep({
          ...room,
          conns: known ? [replace(first), ...rest.map(replace)] : [first, ...rest, conn],
        });
      }
      case 'greeted':
        return room.conns.some((conn) => conn.socket === event.socket && conn.phase.kind === 'greeting')
          ? roomOf(
              room,
              room.conns.map(
                (conn): Conn<S> => (conn.socket === event.socket ? { ...conn, phase: { kind: 'open' } } : conn),
              ),
              room.outbox,
            )
          : room;
      // a sync throw (greeting) or a later rejection of onConnect's promise (open); a closing
      // conn keeps its first cause, and a socket that is gone is not brought back
      case 'greetFailed':
        return room.conns.some((conn) => conn.socket === event.socket && conn.phase.kind !== 'closing')
          ? markClosing(room, [event.socket], { kind: 'fault' })
          : room;
      case 'published':
        return publish(room, event.data, event.target);
      // a key among the recent keys: the same room (no sweep, no delivery, no write)
      case 'publishedOnce': {
        const recent = acceptKey(room.recent, event.key);
        return recent === room.recent ? room : publish({ ...room, recent }, event.data, event.target);
      }
      case 'remembered': {
        const recent = saved(room.recent);
        return recent === room.recent ? room : { ...room, recent };
      }
      // #22: relay to every open conn, the sender included (as before); ignore drops the frame
      case 'clientMessage': {
        const swept = sweep(room);
        return clientMessages === 'relay' ? enqueue(swept, swept.conns.filter(isOpen), event.data) : swept;
      }
      case 'sent':
        return { ...room, outbox: removeFirstDelivery(room.outbox, event.socket) };
      // a failed send closes that socket (1011); the deliveries to the others stay (#24)
      case 'sendFailed':
        return room.conns.some((conn) => conn.socket === event.socket)
          ? markClosing(room, [event.socket], { kind: 'fault' })
          : room;
      case 'peerClosed':
        return upsertClosing(room, room.conns, room.outbox, event.socket, {
          kind: 'peer',
          code: event.code,
          reason: event.reason,
        });
      case 'errored':
        return upsertClosing(room, room.conns, room.outbox, event.socket, { kind: 'fault' });
      case 'closeDone':
        return drop(room, event.socket);
      // only the alarm strategy sweeps here; with 'lazy' or 'off' an alarm is the subclass's own
      case 'alarmFired': {
        if (autoClose.kind !== 'alarm') return room;
        const stale = room.conns.filter((conn) => isOpen(conn) && isStale(conn, room.now, autoClose.timeout));
        return markClosing(
          room,
          stale.map((conn) => conn.socket),
          { kind: 'stale' },
        );
      }
      case 'alarmSet':
        return { ...room, alarm: { kind: 'armed', at: event.at } };
      default: {
        const _exhaustive: never = event;
        return _exhaustive;
      }
    }
  };

  const transition = (room: Room<S>, event: RoomEvent<S>): Room<S> => {
    switch (room.kind) {
      case 'idle':
        return fromIdle(room, event);
      case 'live':
        return fromLive(room, event);
      default: {
        const _exhaustive: never = room;
        return _exhaustive;
      }
    }
  };

  const remembers = (recent: RecentKeys): RoomEffect<S>[] =>
    recent.kind === 'unsaved' ? [{ kind: 'remember', keys: recent.keys }] : [];

  const fx = (room: Room<S>): readonly RoomEffect<S>[] => {
    switch (room.kind) {
      // An empty room never touches the alarm: it may be a subclass's own, and a sync handler
      // only knows it as 'unknown'. As on main, the next alarm() finds the room empty and does
      // not re-arm, so an empty room wakes at most once.
      // (a keyed broadcast to an empty room still remembers its key)
      case 'idle':
        return remembers(room.recent);
      case 'live': {
        const closes = room.conns.flatMap((conn): RoomEffect<S>[] =>
          conn.phase.kind === 'closing'
            ? [{ kind: 'close', socket: conn.socket, ...closeFrame(conn.phase.cause) }]
            : [],
        );
        const greets = room.conns.flatMap((conn): RoomEffect<S>[] =>
          conn.phase.kind === 'greeting' ? [{ kind: 'greet', socket: conn.socket }] : [],
        );
        const sends = room.outbox.map((delivery): RoomEffect<S> => ({ kind: 'send', ...delivery }));
        const alarms: RoomEffect<S>[] =
          autoClose.kind === 'alarm' &&
          room.alarm.kind === 'none' &&
          room.conns.some((conn) => conn.phase.kind !== 'closing')
            ? [{ kind: 'setAlarm', at: room.now + autoClose.interval }]
            : [];
        // remember first: the put is issued before the sends, so the output gate holds them
        // (and the RPC reply) until the key is durable
        return [...remembers(room.recent), ...closes, ...greets, ...sends, ...alarms];
      }
      default: {
        const _exhaustive: never = room;
        return _exhaustive;
      }
    }
  };

  return { transition, fx };
};

export class RoomDidNotSettleError extends Error {
  constructor(maxSteps: number) {
    super(`room did not settle within ${maxSteps} effects`);
    this.name = 'RoomDidNotSettleError';
  }
}

// The driver loop: run the first pending effect, feed its completion event back, until `fx`
// is empty. Every completion event removes its own effect (`remembered` removes `remember`).
// It adds none, except that
// `sendFailed` swaps its `send` for one `close` of that socket (#24) and `greetFailed` swaps
// its `greet` for one `close` (#26). So a room settles within `2 * fx(room).length` steps
// (see the "settles" table tests); the bound, sized to the room, only turns a modelling bug
// into an error, which the driver logs. Never a constant: a fixed cap would stop a broadcast
// to a room larger than it mid-delivery (specs/room.qnt: bugFixedBound).
export const settle = <S>(
  room: Room<S>,
  machine: RoomMachine<S>,
  run: (effect: RoomEffect<S>) => RoomEvent<S>,
  maxSteps = 2 * machine.fx(room).length,
): Room<S> => {
  let current = room;
  for (let step = 0; ; step++) {
    const [effect] = machine.fx(current);
    if (effect === undefined) return current;
    if (step >= maxSteps) throw new RoomDidNotSettleError(maxSteps);
    current = machine.transition(current, run(effect));
  }
};

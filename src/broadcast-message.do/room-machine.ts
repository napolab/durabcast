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
// as one ctx.storage value (128 KiB at most on a key-value-backed object), each with the
// digest of its message: a key takes at most 2 bytes per unit there, a digest 1 byte per hex
// digit, so MAX_RECENT_KEYS entries of this length stay within 88 KiB (with 32 bytes of
// object overhead each).
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
// the length of a message digest (./message-digest.ts): SHA-256 in lowercase hex
export const MESSAGE_DIGEST_LENGTH = 64;

export class IdempotencyKeyTooLongError extends TypeError {
  constructor(readonly length: number) {
    super(`idempotencyKey is ${length} characters long; at most ${MAX_IDEMPOTENCY_KEY_LENGTH} are allowed`);
    this.name = 'IdempotencyKeyTooLongError';
  }
}

// A keyed broadcast whose key the room remembers with a different message (or with an
// unknown one: a plain key stored by an earlier version). Nothing was delivered; the call
// rejects with this, so that a key claimed first never drops a later message silently.
export class IdempotencyKeyConflictError extends Error {
  constructor(readonly key: string) {
    super('idempotencyKey conflict: the key was already used for a different message, which was not delivered');
    this.name = 'IdempotencyKeyConflictError';
  }
}

// True for an IdempotencyKeyConflictError, in the object or as it arrives over RPC: a plain
// Error whose message starts with the class name (RPC keeps neither the class nor, as of this
// writing, the name; a kept name is recognised too).
export const isIdempotencyKeyConflict = (error: unknown): boolean =>
  error instanceof Error &&
  (error.name === 'IdempotencyKeyConflictError' || error.message.startsWith('IdempotencyKeyConflictError: '));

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

// A remembered idempotency key with the digest of the message it published. A plain string
// is a key stored by an earlier version (before digests): its message is unknown. This is
// also the storage format, so a list written by an earlier version is read as it is.
export type KeyEntry = string | { readonly key: string; readonly digest: string };

// The recently processed idempotency keys (broadcast's idempotencyKey), oldest first, at most
// MAX_RECENT_KEYS. They live in ctx.storage, so they survive hibernation and a new instance.
// unknown: the handler did not read them (only a keyed broadcast awaits the storage read);
// unsaved: a key was added and the `remember` effect (a put of the whole list) is pending.
export type RecentKeys =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'stored'; readonly entries: readonly KeyEntry[] }
  | { readonly kind: 'unsaved'; readonly entries: readonly KeyEntry[] };

// refusals: the keys of keyed broadcasts that conflicted, oldest first; fx reports each to its
// caller (`refuse`), and `refused` removes it
export type Room<S> =
  | {
      readonly kind: 'idle';
      readonly now: number;
      readonly alarm: Alarm;
      readonly recent: RecentKeys;
      readonly refusals: readonly string[];
    }
  | {
      readonly kind: 'live';
      readonly now: number;
      readonly alarm: Alarm;
      readonly recent: RecentKeys;
      readonly refusals: readonly string[];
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
  // broadcast(message, { idempotencyKey }): published unless the key is among the recent keys;
  // `digest` is the message's (./message-digest.ts), computed by the driver
  | {
      readonly kind: 'publishedOnce';
      readonly data: Data;
      readonly target: Target<S>;
      readonly key: string;
      readonly digest: string;
    }
  | { readonly kind: 'remembered' }
  | { readonly kind: 'refused'; readonly key: string }
  | { readonly kind: 'clientMessage'; readonly socket: S; readonly data: Data }
  | { readonly kind: 'sent'; readonly socket: S }
  | { readonly kind: 'sendFailed'; readonly socket: S }
  | { readonly kind: 'peerClosed'; readonly socket: S; readonly code: number; readonly reason: string }
  | { readonly kind: 'errored'; readonly socket: S }
  | { readonly kind: 'closeDone'; readonly socket: S }
  | { readonly kind: 'alarmFired' }
  | { readonly kind: 'alarmSet'; readonly at: number };

export type RoomEffect<S> =
  | { readonly kind: 'refuse'; readonly key: string } // reject the keyed broadcast's call
  | { readonly kind: 'remember'; readonly entries: readonly KeyEntry[] } // ctx.storage.put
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
  // events.reduce(transition, room), in one pass over the room for each run of consecutive
  // `sent` or `closeDone` events: settle folds a whole round of completions with it
  readonly transitionAll: (room: Room<S>, events: readonly RoomEvent<S>[]) => Room<S>;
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

type Base = {
  readonly now: number;
  readonly alarm: Alarm;
  readonly recent: RecentKeys;
  readonly refusals: readonly string[];
};

const roomOf = <S>(base: Base, conns: readonly Conn<S>[], outbox: readonly Delivery<S>[]): Room<S> => {
  const { now, alarm, recent, refusals } = base;
  const [first, ...rest] = conns;
  if (first === undefined) return { kind: 'idle', now, alarm, recent, refusals };
  return { kind: 'live', now, alarm, recent, refusals, conns: [first, ...rest], outbox };
};

const keyOf = (entry: KeyEntry): string => (typeof entry === 'string' ? entry : entry.key);

// What a keyed broadcast is, against the recent keys:
// unread  the keys were not read (the driver always reads them first): nothing happens;
// fresh   the key is not among them: it is appended with the digest (the oldest evicted past
//         MAX_RECENT_KEYS) and the message is published;
// duplicate  the key with the same digest: a retry, nothing happens;
// conflict   the key with another digest, or a plain key stored before digests (its message
//         is unknown): refused, nothing delivered or written, so the first claim stays.
type Verdict =
  | { readonly kind: 'unread' }
  | { readonly kind: 'fresh'; readonly recent: RecentKeys }
  | { readonly kind: 'duplicate' }
  | { readonly kind: 'conflict' };

const judge = (recent: RecentKeys, key: string, digest: string): Verdict => {
  if (recent.kind === 'unknown') return { kind: 'unread' };
  const entry = recent.entries.find((candidate) => keyOf(candidate) === key);
  if (entry === undefined) {
    return {
      kind: 'fresh',
      recent: { kind: 'unsaved', entries: [...recent.entries, { key, digest }].slice(-MAX_RECENT_KEYS) },
    };
  }
  return typeof entry !== 'string' && entry.digest === digest ? { kind: 'duplicate' } : { kind: 'conflict' };
};

const saved = (recent: RecentKeys): RecentKeys =>
  recent.kind === 'unsaved' ? { kind: 'stored', entries: recent.entries } : recent;

// `refused`: the first pending refusal of that key leaves (the same array if none is pending)
const withoutRefusal = (refusals: readonly string[], key: string): readonly string[] => {
  const index = refusals.indexOf(key);
  return index === -1 ? refusals : [...refusals.slice(0, index), ...refusals.slice(index + 1)];
};

export const rebuild = <S>(snap: Snapshot<S>): Room<S> =>
  roomOf(
    { ...snap, refusals: [] },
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

// Sets, not arrays: an alarm or a lazy sweep may close every socket of a large room at once.
const markClosing = <S>(room: Live<S>, closing: ReadonlySet<S>, cause: CloseCause): Room<S> =>
  roomOf(
    room,
    room.conns.map((conn) => (closing.has(conn.socket) ? { ...conn, phase: { kind: 'closing', cause } } : conn)),
    room.outbox.filter((delivery) => !closing.has(delivery.socket)),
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

// closeDone of each of `sockets`: their conns and deliveries leave the room
const drop = <S>(room: Live<S>, sockets: ReadonlySet<S>): Room<S> =>
  roomOf(
    room,
    room.conns.filter((conn) => !sockets.has(conn.socket)),
    room.outbox.filter((delivery) => !sockets.has(delivery.socket)),
  );

// sent for each of `sockets` (one per send): the first delivery to that socket leaves the outbox
// per event, as one event at a time would remove it, in one pass
const removeFirstDeliveries = <S>(outbox: readonly Delivery<S>[], sockets: readonly S[]): readonly Delivery<S>[] => {
  const counts = new Map<S, number>();
  for (const socket of sockets) counts.set(socket, (counts.get(socket) ?? 0) + 1);
  return outbox.filter((delivery) => {
    const count = counts.get(delivery.socket) ?? 0;
    if (count === 0) return true;
    counts.set(delivery.socket, count - 1);
    return false;
  });
};

// transitionAll's grouping: consecutive `sent` / `closeDone` events, one run per kind change
type Run<S> =
  | { readonly kind: 'sent' | 'closeDone'; readonly sockets: S[] }
  | { readonly kind: 'one'; readonly event: RoomEvent<S> };

const runsOf = <S>(events: readonly RoomEvent<S>[]): readonly Run<S>[] => {
  const runs: Run<S>[] = [];
  for (const event of events) {
    const last = runs.at(-1);
    if (event.kind !== 'sent' && event.kind !== 'closeDone') runs.push({ kind: 'one', event });
    else if (last !== undefined && last.kind === event.kind) last.sockets.push(event.socket);
    else runs.push({ kind: event.kind, sockets: [event.socket] });
  }
  return runs;
};

export const createRoomMachine = <S>(config: RoomConfig): RoomMachine<S> => {
  const { autoClose, clientMessages } = config;

  // #23, lazy strategy only: stale open conns become closing(stale) and lose their pending
  // deliveries, before the event enqueues anything. A greeting conn is not swept (it is greeted
  // within the same dispatch), a closing one keeps its cause. Nothing stale: the same room.
  const sweep = (room: Live<S>): Live<S> => {
    if (autoClose.kind !== 'lazy') return room;
    const swept = new Set(
      room.conns
        .filter((conn) => isOpen(conn) && isStale(conn, room.now, autoClose.timeout))
        .map((conn) => conn.socket),
    );
    if (swept.size === 0) return room;
    const close = (conn: Conn<S>): Conn<S> =>
      swept.has(conn.socket) ? { ...conn, phase: { kind: 'closing', cause: { kind: 'stale' } } } : conn;
    const [first, ...rest] = room.conns;
    return {
      ...room,
      conns: [close(first), ...rest.map(close)],
      outbox: room.outbox.filter((delivery) => !swept.has(delivery.socket)),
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
        const verdict = judge(room.recent, event.key, event.digest);
        switch (verdict.kind) {
          case 'fresh':
            return { ...room, recent: verdict.recent };
          case 'conflict':
            return { ...room, refusals: [...room.refusals, event.key] };
          case 'unread':
          case 'duplicate':
            return room;
          default: {
            const _exhaustive: never = verdict;
            return _exhaustive;
          }
        }
      }
      case 'remembered': {
        const recent = saved(room.recent);
        return recent === room.recent ? room : { ...room, recent };
      }
      case 'refused': {
        const refusals = withoutRefusal(room.refusals, event.key);
        return refusals === room.refusals ? room : { ...room, refusals };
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
          ? markClosing(room, new Set([event.socket]), { kind: 'fault' })
          : room;
      case 'published':
        return publish(room, event.data, event.target);
      // a duplicate: the same room (no sweep, no delivery, no write); a conflict: only the
      // refusal is added (no sweep, no delivery, no write either)
      case 'publishedOnce': {
        const verdict = judge(room.recent, event.key, event.digest);
        switch (verdict.kind) {
          case 'fresh':
            return publish({ ...room, recent: verdict.recent }, event.data, event.target);
          case 'conflict':
            return { ...room, refusals: [...room.refusals, event.key] };
          case 'unread':
          case 'duplicate':
            return room;
          default: {
            const _exhaustive: never = verdict;
            return _exhaustive;
          }
        }
      }
      case 'remembered': {
        const recent = saved(room.recent);
        return recent === room.recent ? room : { ...room, recent };
      }
      case 'refused': {
        const refusals = withoutRefusal(room.refusals, event.key);
        return refusals === room.refusals ? room : { ...room, refusals };
      }
      // #22: relay to every open conn, the sender included (as before); ignore drops the frame
      case 'clientMessage': {
        const swept = sweep(room);
        return clientMessages === 'relay' ? enqueue(swept, swept.conns.filter(isOpen), event.data) : swept;
      }
      case 'sent':
        return { ...room, outbox: removeFirstDeliveries(room.outbox, [event.socket]) };
      // a failed send closes that socket (1011); the deliveries to the others stay (#24)
      case 'sendFailed':
        return room.conns.some((conn) => conn.socket === event.socket)
          ? markClosing(room, new Set([event.socket]), { kind: 'fault' })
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
        return drop(room, new Set([event.socket]));
      // only the alarm strategy sweeps here; with 'lazy' or 'off' an alarm is the subclass's own
      case 'alarmFired': {
        if (autoClose.kind !== 'alarm') return room;
        const stale = room.conns.filter((conn) => isOpen(conn) && isStale(conn, room.now, autoClose.timeout));
        return markClosing(room, new Set(stale.map((conn) => conn.socket)), { kind: 'stale' });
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

  // A run of consecutive `sent` (or `closeDone`) events is applied at once: the same room as
  // one at a time (an idle room stays the same), in one pass instead of one per event.
  const applyRun = (room: Room<S>, run: Run<S>): Room<S> => {
    switch (run.kind) {
      case 'one':
        return transition(room, run.event);
      case 'sent':
        return room.kind === 'live' ? { ...room, outbox: removeFirstDeliveries(room.outbox, run.sockets) } : room;
      case 'closeDone':
        return room.kind === 'live' ? drop(room, new Set(run.sockets)) : room;
      default: {
        const _exhaustive: never = run;
        return _exhaustive;
      }
    }
  };

  const transitionAll = (room: Room<S>, events: readonly RoomEvent<S>[]): Room<S> =>
    runsOf(events).reduce(applyRun, room);

  const remembers = (recent: RecentKeys): RoomEffect<S>[] =>
    recent.kind === 'unsaved' ? [{ kind: 'remember', entries: recent.entries }] : [];

  // first of all: no I/O, the driver records each and rejects the call once the room settled
  const refuses = (refusals: readonly string[]): RoomEffect<S>[] =>
    refusals.map((key): RoomEffect<S> => ({ kind: 'refuse', key }));

  const fx = (room: Room<S>): readonly RoomEffect<S>[] => {
    switch (room.kind) {
      // An empty room never touches the alarm: it may be a subclass's own, and a sync handler
      // only knows it as 'unknown'. As on main, the next alarm() finds the room empty and does
      // not re-arm, so an empty room wakes at most once.
      // (a keyed broadcast to an empty room still remembers its key, or reports its conflict)
      case 'idle':
        return [...refuses(room.refusals), ...remembers(room.recent)];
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
        return [...refuses(room.refusals), ...remembers(room.recent), ...closes, ...greets, ...sends, ...alarms];
      }
      default: {
        const _exhaustive: never = room;
        return _exhaustive;
      }
    }
  };

  return { transition, transitionAll, fx };
};

// A completion that removes exactly its own effect from fx(room) and changes no other (the
// "settles in rounds" table tests check it along every run): settle may run the rest of a
// round without recomputing fx. A failed send or greet swaps its effect for a close and can
// change the others (e.g. no alarm once every conn is closing), so it ends the round; so does
// anything that is not a completion.
export const removesOnlyItsEffect = <S>(event: RoomEvent<S>): boolean => {
  switch (event.kind) {
    case 'sent':
    case 'greeted':
    case 'closeDone':
    case 'remembered':
    case 'refused':
    case 'alarmSet':
      return true;
    case 'sendFailed':
    case 'greetFailed':
    case 'connected':
    case 'published':
    case 'publishedOnce':
    case 'clientMessage':
    case 'peerClosed':
    case 'errored':
    case 'alarmFired':
      return false;
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
};

export class RoomDidNotSettleError extends Error {
  constructor(maxSteps: number) {
    super(`room did not settle within ${maxSteps} effects`);
    this.name = 'RoomDidNotSettleError';
  }
}

// The driver loop, in rounds: compute fx(room) once, run its effects in order, and fold their
// completion events with transitionAll; recompute fx when the round is used up, or right after
// a completion that does not just remove its own effect (a failed send or greet). Stop when fx
// is empty. That is the same as running fx(room)[0] one step at a time (specs/room.qnt:
// roundsMatchSteps), but fx runs a constant number of times per event instead of once per
// effect, so a broadcast costs O(n) in the room's size, not O(n²). (Each failed send or greet
// still costs one more fx.)
//
// Every completion event removes its own effect (`remembered` removes `remember`, `refused`
// removes `refuse`). It adds
// none, except that `sendFailed` swaps its `send` for one `close` of that socket (#24) and
// `greetFailed` swaps its `greet` for one `close` (#26). So a room settles within
// `2 * fx(room).length` effects run (see the "settles" table tests); the bound, sized to the
// room, only turns a modelling bug into an error, which the driver logs. Never a constant: a
// fixed cap would stop a broadcast to a room larger than it mid-delivery (specs/room.qnt:
// bugFixedBound).
export const settle = <S>(
  room: Room<S>,
  machine: RoomMachine<S>,
  run: (effect: RoomEffect<S>) => RoomEvent<S>,
  maxSteps = 2 * machine.fx(room).length,
): Room<S> => {
  let current = room;
  let steps = 0;
  for (;;) {
    const round = machine.fx(current);
    if (round.length === 0) return current;
    const events: RoomEvent<S>[] = [];
    for (const effect of round) {
      if (steps >= maxSteps) throw new RoomDidNotSettleError(maxSteps);
      steps++;
      const event = run(effect);
      events.push(event);
      if (!removesOnlyItsEffect(event)) break;
    }
    current = machine.transitionAll(current, events);
  }
};

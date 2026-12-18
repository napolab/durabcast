// The room as a finite automaton (#25). Pure: no `cloudflare:*` import, no clock, no
// randomness. The socket handle `S` is opaque; the driver in `./index.ts` rebuilds the room
// from what survives hibernation on every event, feeds it one event and runs `fx` to a fixpoint.
// Model: specs/room.qnt.

import type { BroadcastMessageOptions } from './types';

export type Data = string | ArrayBuffer;

export const DEFAULT_INTERVAL = 30 * 1000;
export const DEFAULT_TIMEOUT = 60 * 1000;

export type RoomConfig = {
  readonly autoClose:
    | { readonly kind: 'off' }
    | { readonly kind: 'alarm'; readonly interval: number; readonly timeout: number };
};

export type CloseCause = { readonly kind: 'stale' };

export type ConnPhase = { readonly kind: 'open' } | { readonly kind: 'closing'; readonly cause: CloseCause };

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

export type Room<S> =
  | { readonly kind: 'idle'; readonly now: number; readonly alarm: Alarm }
  | {
      readonly kind: 'live';
      readonly now: number;
      readonly alarm: Alarm;
      readonly conns: readonly [Conn<S>, ...Conn<S>[]];
      readonly outbox: readonly Delivery<S>[];
    };

type Live<S> = Extract<Room<S>, { kind: 'live' }>;

export type Target<S> = { readonly uid: readonly string[]; readonly excludes: readonly S[] };

export type RoomEvent<S> =
  | { readonly kind: 'connected'; readonly socket: S; readonly uid: string }
  | { readonly kind: 'published'; readonly data: Data; readonly target: Target<S> }
  | { readonly kind: 'clientMessage'; readonly socket: S; readonly data: Data }
  | { readonly kind: 'sent'; readonly socket: S }
  | { readonly kind: 'peerClosed'; readonly socket: S; readonly code: number; readonly reason: string }
  | { readonly kind: 'closeDone'; readonly socket: S }
  | { readonly kind: 'alarmFired' }
  | { readonly kind: 'alarmSet'; readonly at: number }
  | { readonly kind: 'alarmDeleted' };

export type RoomEffect<S> =
  | { readonly kind: 'close'; readonly socket: S; readonly code: number; readonly reason: string }
  | { readonly kind: 'send'; readonly socket: S; readonly data: Data }
  | { readonly kind: 'setAlarm'; readonly at: number }
  | { readonly kind: 'deleteAlarm' };

// what survives hibernation, read by the driver on every event
export type Snapshot<S> = {
  readonly now: number;
  readonly alarm: Alarm;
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

export const toRoomConfig = (
  options: Pick<BroadcastMessageOptions, 'autoClose' | 'interval' | 'timeout'>,
): RoomConfig =>
  options.autoClose === false
    ? { autoClose: { kind: 'off' } }
    : {
        autoClose: {
          kind: 'alarm',
          interval: options.interval ?? DEFAULT_INTERVAL,
          timeout: options.timeout ?? DEFAULT_TIMEOUT,
        },
      };

export const alarmOf = (stored: number | null): Alarm =>
  stored === null ? { kind: 'none' } : { kind: 'armed', at: stored };

// The last auto-response (ping) wins over the connection time, as isAliveSocket always did.
export const lastSeenOf = (socket: { readonly connectedAt: number; readonly autoResponseAt: number | null }): number =>
  socket.autoResponseAt ?? socket.connectedAt;

export const isStale = (conn: { readonly lastSeenAt: number }, now: number, timeout: number): boolean =>
  now - conn.lastSeenAt >= timeout;

export const closeFrame = (cause: CloseCause): { readonly code: number; readonly reason: string } => {
  switch (cause.kind) {
    case 'stale':
      return { code: 1000, reason: 'idle timeout' };
    default: {
      const _exhaustive: never = cause.kind;
      return _exhaustive;
    }
  }
};

const roomOf = <S>(
  base: { readonly now: number; readonly alarm: Alarm },
  conns: readonly Conn<S>[],
  outbox: readonly Delivery<S>[],
): Room<S> => {
  const [first, ...rest] = conns;
  if (first === undefined) return { kind: 'idle', now: base.now, alarm: base.alarm };
  return { kind: 'live', now: base.now, alarm: base.alarm, conns: [first, ...rest], outbox };
};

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
  const { autoClose } = config;

  const fromIdle = (room: Extract<Room<S>, { kind: 'idle' }>, event: RoomEvent<S>): Room<S> => {
    switch (event.kind) {
      case 'connected':
        return roomOf(
          room,
          [{ socket: event.socket, uid: event.uid, lastSeenAt: room.now, phase: { kind: 'open' } }],
          [],
        );
      case 'alarmSet':
        return { ...room, alarm: { kind: 'armed', at: event.at } };
      case 'alarmDeleted':
        return { ...room, alarm: { kind: 'none' } };
      case 'published':
      case 'clientMessage':
      case 'sent':
      case 'peerClosed':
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
        const conn: Conn<S> = { socket: event.socket, uid: event.uid, lastSeenAt: room.now, phase: { kind: 'open' } };
        const known = room.conns.some((c) => c.socket === event.socket);
        const conns = known ? room.conns.map((c) => (c.socket === event.socket ? conn : c)) : [...room.conns, conn];
        return roomOf(room, conns, room.outbox);
      }
      case 'published': {
        const { uid, excludes } = event.target;
        const targets = room.conns.filter(
          (conn) => isOpen(conn) && (uid.length === 0 || uid.includes(conn.uid)) && !excludes.includes(conn.socket),
        );
        return enqueue(room, targets, event.data);
      }
      case 'clientMessage':
        return enqueue(room, room.conns.filter(isOpen), event.data);
      case 'sent':
        return { ...room, outbox: removeFirstDelivery(room.outbox, event.socket) };
      // the server does not reply to a peer close yet (#24): the conn is simply gone
      case 'peerClosed':
      case 'closeDone':
        return drop(room, event.socket);
      case 'alarmFired': {
        if (autoClose.kind === 'off') return room;
        const closing = room.conns.filter((conn) => isOpen(conn) && isStale(conn, room.now, autoClose.timeout));
        return roomOf(
          room,
          room.conns.map((conn) =>
            closing.includes(conn) ? { ...conn, phase: { kind: 'closing', cause: { kind: 'stale' } } } : conn,
          ),
          room.outbox.filter((delivery) => !closing.some((conn) => conn.socket === delivery.socket)),
        );
      }
      case 'alarmSet':
        return { ...room, alarm: { kind: 'armed', at: event.at } };
      case 'alarmDeleted':
        return { ...room, alarm: { kind: 'none' } };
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

  const fx = (room: Room<S>): readonly RoomEffect<S>[] => {
    switch (room.kind) {
      case 'idle':
        return autoClose.kind === 'alarm' && room.alarm.kind !== 'none' ? [{ kind: 'deleteAlarm' }] : [];
      case 'live': {
        const closes = room.conns.flatMap((conn): RoomEffect<S>[] =>
          conn.phase.kind === 'closing'
            ? [{ kind: 'close', socket: conn.socket, ...closeFrame(conn.phase.cause) }]
            : [],
        );
        const sends = room.outbox.map((delivery): RoomEffect<S> => ({ kind: 'send', ...delivery }));
        const alarms: RoomEffect<S>[] =
          autoClose.kind === 'alarm' &&
          room.alarm.kind === 'none' &&
          room.conns.some((conn) => conn.phase.kind !== 'closing')
            ? [{ kind: 'setAlarm', at: room.now + autoClose.interval }]
            : [];
        return [...closes, ...sends, ...alarms];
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
// is empty. Every completion event removes its own effect and adds none, except that a room
// emptied by `closeDone` may then owe one `deleteAlarm`. So a room settles within
// `fx(room).length + 1` steps (see the "settles" table test); the bound, sized to the room,
// only turns a modelling bug into an error.
export const settle = <S>(
  room: Room<S>,
  machine: RoomMachine<S>,
  run: (effect: RoomEffect<S>) => RoomEvent<S>,
  maxSteps = machine.fx(room).length + 1,
): Room<S> => {
  let current = room;
  for (let step = 0; ; step++) {
    const [effect] = machine.fx(current);
    if (effect === undefined) return current;
    if (step >= maxSteps) throw new RoomDidNotSettleError(maxSteps);
    current = machine.transition(current, run(effect));
  }
};

import {
  type Alarm,
  type Conn,
  type Delivery,
  type Room,
  type RoomConfig,
  RoomDidNotSettleError,
  type RoomEffect,
  type RoomEvent,
  type Snapshot,
  alarmOf,
  closeFrame,
  createRoomMachine,
  isStale,
  lastSeenOf,
  rebuild,
  settle,
  toRoomConfig,
} from './room-machine';

// Sockets are opaque handles to the machine: plain strings stand in for them here.
type S = string;

const alarmConfig: RoomConfig = { autoClose: { kind: 'alarm', interval: 30, timeout: 60 } };
const offConfig: RoomConfig = { autoClose: { kind: 'off' } };

const NONE: Alarm = { kind: 'none' };
const UNKNOWN: Alarm = { kind: 'unknown' };
const armed = (at: number): Alarm => ({ kind: 'armed', at });

const open = (socket: S, lastSeenAt = 90, uid = `u${socket}`): Conn<S> => ({
  socket,
  uid,
  lastSeenAt,
  phase: { kind: 'open' },
});
const stale = (socket: S, lastSeenAt = 0, uid = `u${socket}`): Conn<S> => ({
  socket,
  uid,
  lastSeenAt,
  phase: { kind: 'closing', cause: { kind: 'stale' } },
});
const to = (socket: S, data: string): Delivery<S> => ({ socket, data });

const idle = (alarm: Alarm = NONE, now = 100): Room<S> => ({ kind: 'idle', now, alarm });
const live = (
  conns: readonly [Conn<S>, ...Conn<S>[]],
  outbox: readonly Delivery<S>[] = [],
  alarm: Alarm = NONE,
  now = 100,
): Room<S> => ({
  kind: 'live',
  now,
  alarm,
  conns,
  outbox,
});

// Runs every effect to its completion event, as the driver does when nothing throws.
const complete = (effect: RoomEffect<S>): RoomEvent<S> => {
  switch (effect.kind) {
    case 'close':
      return { kind: 'closeDone', socket: effect.socket };
    case 'send':
      return { kind: 'sent', socket: effect.socket };
    case 'setAlarm':
      return { kind: 'alarmSet', at: effect.at };
    case 'deleteAlarm':
      return { kind: 'alarmDeleted' };
    default: {
      const _exhaustive: never = effect;
      return _exhaustive;
    }
  }
};

const everyone = { uid: [], excludes: [] } as const;

describe('toRoomConfig', () => {
  it.each([
    { options: {}, expected: { autoClose: { kind: 'alarm', interval: 30_000, timeout: 60_000 } } },
    { options: { autoClose: true }, expected: { autoClose: { kind: 'alarm', interval: 30_000, timeout: 60_000 } } },
    { options: { autoClose: false, interval: 1, timeout: 2 }, expected: { autoClose: { kind: 'off' } } },
    { options: { interval: 5, timeout: 7 }, expected: { autoClose: { kind: 'alarm', interval: 5, timeout: 7 } } },
    { options: { interval: 0, timeout: 0 }, expected: { autoClose: { kind: 'alarm', interval: 0, timeout: 0 } } },
  ])('$options', ({ options, expected }) => {
    expect(toRoomConfig(options)).toEqual(expected);
  });
});

describe('lastSeenOf', () => {
  it.each([
    { connectedAt: 10, autoResponseAt: null, expected: 10 },
    { connectedAt: 10, autoResponseAt: 50, expected: 50 },
    // the auto-response timestamp wins even when older, as isAliveSocket always did
    { connectedAt: 10, autoResponseAt: 5, expected: 5 },
    { connectedAt: 10, autoResponseAt: 0, expected: 0 },
  ])('connectedAt $connectedAt, autoResponseAt $autoResponseAt', ({ connectedAt, autoResponseAt, expected }) => {
    expect(lastSeenOf({ connectedAt, autoResponseAt })).toBe(expected);
  });
});

describe('isStale', () => {
  it.each([
    { lastSeenAt: 41, now: 100, timeout: 60, expected: false }, // timeout - 1
    { lastSeenAt: 40, now: 100, timeout: 60, expected: true }, // timeout
    { lastSeenAt: 39, now: 100, timeout: 60, expected: true }, // timeout + 1
    { lastSeenAt: 100, now: 100, timeout: 0, expected: true },
  ])('now - $lastSeenAt vs $timeout', ({ lastSeenAt, now, timeout, expected }) => {
    expect(isStale({ lastSeenAt }, now, timeout)).toBe(expected);
  });
});

describe('alarmOf', () => {
  it.each([
    { stored: null, expected: { kind: 'none' } },
    { stored: 0, expected: { kind: 'armed', at: 0 } },
    { stored: 5, expected: { kind: 'armed', at: 5 } },
  ])('$stored', ({ stored, expected }) => {
    expect(alarmOf(stored)).toEqual(expected);
  });
});

describe('closeFrame', () => {
  it('stale closes with 1000 "idle timeout"', () => {
    expect(closeFrame({ kind: 'stale' })).toEqual({ code: 1000, reason: 'idle timeout' });
  });
});

describe('rebuild', () => {
  const entry = (socket: S, open: boolean, connectedAt = 10, autoResponseAt: number | null = null) => ({
    socket,
    open,
    uid: `u${socket}`,
    connectedAt,
    autoResponseAt,
  });

  it.each<{ name: string; snap: Snapshot<S>; expected: Room<S> }>([
    { name: 'no sockets → idle', snap: { now: 7, alarm: armed(9), sockets: [] }, expected: idle(armed(9), 7) },
    {
      name: 'only non-open sockets → idle',
      snap: { now: 7, alarm: UNKNOWN, sockets: [entry('a', false)] },
      expected: idle(UNKNOWN, 7),
    },
    {
      name: 'open sockets become open conns, in order, with lastSeenAt',
      snap: { now: 7, alarm: NONE, sockets: [entry('a', true, 1), entry('b', false), entry('c', true, 2, 5)] },
      expected: live([open('a', 1), open('c', 5)], [], NONE, 7),
    },
  ])('$name', ({ snap, expected }) => {
    expect(rebuild(snap)).toEqual(expected);
  });
});

type Row = { name: string; config?: RoomConfig; from: Room<S>; event: RoomEvent<S>; expected: Room<S> | 'same' };

const rows: Row[] = [
  // ---- idle
  {
    name: 'idle + connected → live with one open conn seen now, alarm kept',
    from: idle(armed(5), 100),
    event: { kind: 'connected', socket: 'a', uid: 'ua' },
    expected: live([open('a', 100, 'ua')], [], armed(5), 100),
  },
  {
    name: 'idle + published → same',
    from: idle(),
    event: { kind: 'published', data: 'x', target: everyone },
    expected: 'same',
  },
  {
    name: 'idle + clientMessage → same',
    from: idle(),
    event: { kind: 'clientMessage', socket: 'a', data: 'x' },
    expected: 'same',
  },
  { name: 'idle + sent → same', from: idle(), event: { kind: 'sent', socket: 'a' }, expected: 'same' },
  {
    name: 'idle + peerClosed → same',
    from: idle(UNKNOWN),
    event: { kind: 'peerClosed', socket: 'a', code: 1000, reason: '' },
    expected: 'same',
  },
  { name: 'idle + closeDone → same', from: idle(), event: { kind: 'closeDone', socket: 'a' }, expected: 'same' },
  { name: 'idle + alarmFired → same', from: idle(armed(1)), event: { kind: 'alarmFired' }, expected: 'same' },
  {
    name: 'idle + alarmSet → armed',
    from: idle(NONE, 3),
    event: { kind: 'alarmSet', at: 9 },
    expected: idle(armed(9), 3),
  },
  {
    name: 'idle + alarmDeleted → none',
    from: idle(UNKNOWN, 3),
    event: { kind: 'alarmDeleted' },
    expected: idle(NONE, 3),
  },

  // ---- live: connected
  {
    name: 'live + connected (new socket) → appended as open, seen now',
    from: live([open('a', 1)], [to('a', 'x')], armed(2), 100),
    event: { kind: 'connected', socket: 'b', uid: 'ub' },
    expected: live([open('a', 1), open('b', 100, 'ub')], [to('a', 'x')], armed(2), 100),
  },
  {
    name: 'live + connected (already rebuilt) → replaced in place',
    from: live([open('a', 1, 'old'), open('b', 2)], [], NONE, 100),
    event: { kind: 'connected', socket: 'a', uid: 'new' },
    expected: live([open('a', 100, 'new'), open('b', 2)], [], NONE, 100),
  },

  // ---- live: published
  {
    name: 'live + published to everyone → one delivery per open conn, appended',
    from: live([open('a'), stale('b'), open('c')], [to('a', 'old')]),
    event: { kind: 'published', data: 'x', target: everyone },
    expected: live([open('a'), stale('b'), open('c')], [to('a', 'old'), to('a', 'x'), to('c', 'x')]),
  },
  {
    name: 'live + published with uid → only matching uids',
    from: live([open('a'), open('b'), open('c')]),
    event: { kind: 'published', data: 'x', target: { uid: ['ub', 'uc'], excludes: [] } },
    expected: live([open('a'), open('b'), open('c')], [to('b', 'x'), to('c', 'x')]),
  },
  {
    name: 'live + published with excludes → all but the excluded sockets',
    from: live([open('a'), open('b'), open('c')]),
    event: { kind: 'published', data: 'x', target: { uid: [], excludes: ['a', 'c'] } },
    expected: live([open('a'), open('b'), open('c')], [to('b', 'x')]),
  },
  {
    name: 'live + published with uid and excludes → both filters apply',
    from: live([open('a'), open('b'), open('c')]),
    event: { kind: 'published', data: 'x', target: { uid: ['ua', 'ub'], excludes: ['a'] } },
    expected: live([open('a'), open('b'), open('c')], [to('b', 'x')]),
  },
  {
    name: 'live + published matching nobody → same outbox',
    from: live([open('a')]),
    event: { kind: 'published', data: 'x', target: { uid: ['nobody'], excludes: [] } },
    expected: live([open('a')]),
  },

  // ---- live: clientMessage (relay)
  {
    name: 'live + clientMessage → relayed to every open conn, sender included',
    from: live([open('a'), stale('b'), open('c')]),
    event: { kind: 'clientMessage', socket: 'a', data: 'hi' },
    expected: live([open('a'), stale('b'), open('c')], [to('a', 'hi'), to('c', 'hi')]),
  },

  // ---- live: sent
  {
    name: 'live + sent → removes only the first delivery to that socket',
    from: live([open('a'), open('b')], [to('b', '0'), to('a', '1'), to('b', '2'), to('a', '3')]),
    event: { kind: 'sent', socket: 'a' },
    expected: live([open('a'), open('b')], [to('b', '0'), to('b', '2'), to('a', '3')]),
  },
  {
    name: 'live + sent for a socket with no delivery → same outbox',
    from: live([open('a'), open('b')], [to('a', '1'), to('b', '2')]),
    event: { kind: 'sent', socket: 'z' },
    expected: live([open('a'), open('b')], [to('a', '1'), to('b', '2')]),
  },

  // ---- live: peerClosed / closeDone
  {
    name: 'live + peerClosed → conn and its deliveries dropped',
    from: live([open('a'), open('b')], [to('a', '1'), to('b', '2')], UNKNOWN, 100),
    event: { kind: 'peerClosed', socket: 'a', code: 1000, reason: '' },
    expected: live([open('b')], [to('b', '2')], UNKNOWN, 100),
  },
  {
    name: 'live + peerClosed of the last conn → idle, alarm kept',
    from: live([open('a')], [to('a', '1')], armed(4), 100),
    event: { kind: 'peerClosed', socket: 'a', code: 1001, reason: 'bye' },
    expected: idle(armed(4), 100),
  },
  {
    name: 'live + peerClosed of an unknown socket → same conns',
    from: live([open('a')], [to('a', '1')]),
    event: { kind: 'peerClosed', socket: 'z', code: 1000, reason: '' },
    expected: live([open('a')], [to('a', '1')]),
  },
  {
    name: 'live + closeDone → conn and its deliveries dropped',
    from: live([stale('a'), open('b')], [to('b', '2')], NONE, 100),
    event: { kind: 'closeDone', socket: 'a' },
    expected: live([open('b')], [to('b', '2')], NONE, 100),
  },
  {
    name: 'live + closeDone of the last conn → idle, alarm kept',
    from: live([stale('a')], [], UNKNOWN, 100),
    event: { kind: 'closeDone', socket: 'a' },
    expected: idle(UNKNOWN, 100),
  },

  // ---- live: alarm
  {
    name: 'live + alarmFired (alarm) → stale open conns closing, their deliveries dropped',
    from: live([open('a', 40), open('b', 41), stale('c', 0)], [to('a', '1'), to('b', '2')], NONE, 100),
    event: { kind: 'alarmFired' },
    expected: live([stale('a', 40), open('b', 41), stale('c', 0)], [to('b', '2')], NONE, 100),
  },
  {
    name: 'live + alarmFired (alarm) with nothing stale → same conns',
    from: live([open('a', 41)], [to('a', '1')], NONE, 100),
    event: { kind: 'alarmFired' },
    expected: live([open('a', 41)], [to('a', '1')], NONE, 100),
  },
  {
    name: 'live + alarmFired (off) → same',
    config: offConfig,
    from: live([open('a', 0)], [], NONE, 100),
    event: { kind: 'alarmFired' },
    expected: 'same',
  },
  {
    name: 'live + alarmSet → armed',
    from: live([open('a')], [to('a', '1')], UNKNOWN),
    event: { kind: 'alarmSet', at: 9 },
    expected: live([open('a')], [to('a', '1')], armed(9)),
  },
  {
    name: 'live + alarmDeleted → none',
    from: live([open('a')], [], armed(9)),
    event: { kind: 'alarmDeleted' },
    expected: live([open('a')], [], NONE),
  },
];

describe('transition', () => {
  it.each(rows)('$name', ({ config = alarmConfig, from, event, expected }) => {
    const { transition } = createRoomMachine<S>(config);
    const next = transition(from, event);
    if (expected === 'same') {
      expect(next).toBe(from);
    } else {
      expect(next).toEqual(expected);
    }
  });

  it.each(rows)('settles after: $name', ({ config = alarmConfig, from, event }) => {
    const machine = createRoomMachine<S>(config);
    const settled = settle(machine.transition(from, event), machine, complete);
    expect(machine.fx(settled)).toEqual([]);
  });
});

describe('fx', () => {
  it.each<{ name: string; config?: RoomConfig; room: Room<S>; expected: RoomEffect<S>[] }>([
    { name: 'idle, no alarm', room: idle(NONE), expected: [] },
    { name: 'idle, armed → deleteAlarm', room: idle(armed(1)), expected: [{ kind: 'deleteAlarm' }] },
    { name: 'idle, unknown → deleteAlarm', room: idle(UNKNOWN), expected: [{ kind: 'deleteAlarm' }] },
    { name: 'idle, armed, autoClose off → nothing', config: offConfig, room: idle(armed(1)), expected: [] },
    {
      name: 'live: close, then send in outbox order, then setAlarm',
      room: live([open('a'), stale('b'), open('c')], [to('c', '1'), to('a', '2')], NONE, 100),
      expected: [
        { kind: 'close', socket: 'b', code: 1000, reason: 'idle timeout' },
        { kind: 'send', socket: 'c', data: '1' },
        { kind: 'send', socket: 'a', data: '2' },
        { kind: 'setAlarm', at: 130 },
      ],
    },
    {
      name: 'live, every conn closing → no setAlarm',
      room: live([stale('a'), stale('b')], [], NONE, 100),
      expected: [
        { kind: 'close', socket: 'a', code: 1000, reason: 'idle timeout' },
        { kind: 'close', socket: 'b', code: 1000, reason: 'idle timeout' },
      ],
    },
    { name: 'live, armed → no setAlarm', room: live([open('a')], [], armed(5)), expected: [] },
    { name: 'live, unknown → no setAlarm', room: live([open('a')], [], UNKNOWN), expected: [] },
    { name: 'live, autoClose off → no setAlarm', config: offConfig, room: live([open('a')], [], NONE), expected: [] },
  ])('$name', ({ config = alarmConfig, room, expected }) => {
    expect(createRoomMachine<S>(config).fx(room)).toEqual(expected);
  });
});

describe('settle (driver loop)', () => {
  it('runs effects one at a time, in fx order: close → send → setAlarm', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    const ran: RoomEffect<S>[] = [];
    const settled = settle(live([open('a'), stale('b')], [to('a', 'x')], NONE, 100), machine, (effect) => {
      ran.push(effect);
      return complete(effect);
    });

    expect(ran).toEqual([
      { kind: 'close', socket: 'b', code: 1000, reason: 'idle timeout' },
      { kind: 'send', socket: 'a', data: 'x' },
      { kind: 'setAlarm', at: 130 },
    ]);
    expect(settled).toEqual(live([open('a')], [], armed(130), 100));
  });

  it('returns a settled room without running anything', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    const room = idle(NONE);
    expect(settle(room, machine, () => expect.fail('no effect expected'))).toBe(room);
  });

  it('allows exactly maxSteps effects', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    const room = live([open('a')], [to('a', '1'), to('a', '2')], armed(1));
    expect(settle(room, machine, complete, 2)).toEqual(live([open('a')], [], armed(1)));
    expect(() => settle(room, machine, complete, 1)).toThrow(RoomDidNotSettleError);
  });

  it('throws RoomDidNotSettleError when a completion never removes its effect', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    const room = live([open('a')], [to('a', '1')], armed(1));
    const run = () => ({ kind: 'alarmFired' }) as const;
    expect(() => settle(room, machine, run)).toThrow(RoomDidNotSettleError);
    expect(() => settle(room, machine, run)).toThrow('room did not settle within 2 effects');
    expect(new RoomDidNotSettleError(1).name).toBe('RoomDidNotSettleError');
  });
});

describe('settle scales with the room', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => open(`s${i}`)) as unknown as [Conn<S>, ...Conn<S>[]];

  it('delivers to more than 10 000 sockets without a step bound error', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    const room = machine.transition(live(many(10_001), [], armed(1)), {
      kind: 'published',
      data: 'x',
      target: everyone,
    });
    let sends = 0;
    settle(room, machine, (effect) => {
      if (effect.kind === 'send') sends++;
      return complete(effect);
    });
    expect(sends).toBe(10_001);
  });

  it('by default allows one step per pending effect plus the deleteAlarm of a room that empties', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    const room = live([stale('a'), stale('b')], [], armed(1));
    const ran: RoomEffect<S>['kind'][] = [];
    const settled = settle(room, machine, (effect) => {
      ran.push(effect.kind);
      return complete(effect);
    });
    expect(ran).toEqual(['close', 'close', 'deleteAlarm']);
    expect(settled).toEqual(idle(NONE));
  });
});

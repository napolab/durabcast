import {
  type Alarm,
  type CloseCause,
  type Conn,
  type Delivery,
  IdempotencyKeyConflictError,
  IdempotencyKeyTooLongError,
  type KeyEntry,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MAX_RECENT_KEYS,
  MESSAGE_DIGEST_LENGTH,
  type RecentKeys,
  type Room,
  type RoomConfig,
  RoomDidNotSettleError,
  type RoomEffect,
  type RoomEvent,
  type Snapshot,
  alarmOf,
  checkIdempotencyKey,
  closeFrame,
  createRoomMachine,
  isIdempotencyKeyConflict,
  isStale,
  lastSeenOf,
  rebuild,
  removesOnlyItsEffect,
  settle,
  toRoomConfig,
} from './room-machine';

// Sockets are opaque handles to the machine: plain strings stand in for them here.
type S = string;

const alarmConfig: RoomConfig = { clientMessages: 'relay', autoClose: { kind: 'alarm', interval: 30, timeout: 60 } };
const offConfig: RoomConfig = { clientMessages: 'relay', autoClose: { kind: 'off' } };
const ignoreConfig: RoomConfig = { clientMessages: 'ignore', autoClose: { kind: 'alarm', interval: 30, timeout: 60 } };
const ignoreOffConfig: RoomConfig = { clientMessages: 'ignore', autoClose: { kind: 'off' } };
// #23: no alarm; stale sockets are closed on the next connected / published / clientMessage
const lazyConfig: RoomConfig = { clientMessages: 'relay', autoClose: { kind: 'lazy', timeout: 60 } };
const lazyIgnoreConfig: RoomConfig = { clientMessages: 'ignore', autoClose: { kind: 'lazy', timeout: 60 } };

const NONE: Alarm = { kind: 'none' };
const UNKNOWN: Alarm = { kind: 'unknown' };
const armed = (at: number): Alarm => ({ kind: 'armed', at });

// idempotency keys (automatic retries): unknown unless a keyed broadcast read them
const KEYS_UNKNOWN: RecentKeys = { kind: 'unknown' };
// the digest of the message 'x' (the driver computes it; any string stands in here), and
// of another message
const DX = 'dx';
const DY = 'dy';
// an entry: a key remembered with the digest of the message it published ('x' by default)
const e = (key: string, digest = DX): KeyEntry => ({ key, digest });
const entries = (...keys: string[]): KeyEntry[] => keys.map((key) => e(key));
// a plain key, as stored before digests (the message is unknown)
const legacy = (key: string): { readonly legacy: string } => ({ legacy: key });
type Arg = string | KeyEntry | { readonly legacy: string };
// helper arguments: a string is a key with digest DX; e() an entry as is; legacy() a plain key
const entryOf = (key: Arg): KeyEntry => {
  if (typeof key === 'string') return e(key);
  return 'legacy' in key ? key.legacy : key;
};
const stored = (...keys: Arg[]): RecentKeys => ({ kind: 'stored', entries: keys.map(entryOf) });
const unsaved = (...keys: Arg[]): RecentKeys => ({ kind: 'unsaved', entries: keys.map(entryOf) });
// k0 … k255: a full window
const FULL = Array.from({ length: 256 }, (_, i) => `k${i}`);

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
const closing = (socket: S, cause: CloseCause, lastSeenAt = 90, uid = `u${socket}`): Conn<S> => ({
  socket,
  uid,
  lastSeenAt,
  phase: { kind: 'closing', cause },
});
// #26: a conn accepted by createRoom whose onConnect has not run yet
const greeting = (socket: S, lastSeenAt = 100, uid = `u${socket}`): Conn<S> => ({
  socket,
  uid,
  lastSeenAt,
  phase: { kind: 'greeting' },
});
const FAULT: CloseCause = { kind: 'fault' };
const peer = (code: number, reason: string): CloseCause => ({ kind: 'peer', code, reason });
const to = (socket: S, data: string): Delivery<S> => ({ socket, data });

const idle = (
  alarm: Alarm = NONE,
  now = 100,
  recent: RecentKeys = KEYS_UNKNOWN,
  refusals: readonly string[] = [],
): Room<S> => ({
  kind: 'idle',
  now,
  alarm,
  recent,
  refusals,
});
const live = (
  conns: readonly [Conn<S>, ...Conn<S>[]],
  outbox: readonly Delivery<S>[] = [],
  alarm: Alarm = NONE,
  now = 100,
  recent: RecentKeys = KEYS_UNKNOWN,
  refusals: readonly string[] = [],
): Room<S> => ({
  kind: 'live',
  now,
  alarm,
  recent,
  refusals,
  conns,
  outbox,
});

// Runs every effect to its completion event, as the driver does when nothing throws.
const complete = (effect: RoomEffect<S>): RoomEvent<S> => {
  switch (effect.kind) {
    case 'refuse':
      return { kind: 'refused', key: effect.key };
    case 'remember':
      return { kind: 'remembered' };
    case 'close':
      return { kind: 'closeDone', socket: effect.socket };
    case 'greet':
      return { kind: 'greeted', socket: effect.socket };
    case 'send':
      return { kind: 'sent', socket: effect.socket };
    case 'setAlarm':
      return { kind: 'alarmSet', at: effect.at };
    default: {
      const _exhaustive: never = effect;
      return _exhaustive;
    }
  }
};

// Same, except that every send throws (#24).
const failSends = (effect: RoomEffect<S>): RoomEvent<S> =>
  effect.kind === 'send' ? { kind: 'sendFailed', socket: effect.socket } : complete(effect);

// Same, except that every onConnect throws (#26).
const failGreets = (effect: RoomEffect<S>): RoomEvent<S> =>
  effect.kind === 'greet' ? { kind: 'greetFailed', socket: effect.socket } : complete(effect);

const everyone = { uid: [], excludes: [] } as const;

describe('toRoomConfig', () => {
  it.each([
    {
      options: {},
      expected: { clientMessages: 'relay', autoClose: { kind: 'alarm', interval: 30_000, timeout: 60_000 } },
    },
    {
      options: { autoClose: true },
      expected: { clientMessages: 'relay', autoClose: { kind: 'alarm', interval: 30_000, timeout: 60_000 } },
    },
    {
      options: { autoClose: false, interval: 1, timeout: 2 },
      expected: { clientMessages: 'relay', autoClose: { kind: 'off' } },
    },
    {
      options: { interval: 5, timeout: 7 },
      expected: { clientMessages: 'relay', autoClose: { kind: 'alarm', interval: 5, timeout: 7 } },
    },
    {
      options: { interval: 0, timeout: 0 },
      expected: { clientMessages: 'relay', autoClose: { kind: 'alarm', interval: 0, timeout: 0 } },
    },
    // #22: clientMessages is independent of autoClose (both branches)
    {
      options: { clientMessages: 'relay' },
      expected: { clientMessages: 'relay', autoClose: { kind: 'alarm', interval: 30_000, timeout: 60_000 } },
    },
    {
      options: { clientMessages: 'ignore' },
      expected: { clientMessages: 'ignore', autoClose: { kind: 'alarm', interval: 30_000, timeout: 60_000 } },
    },
    {
      options: { clientMessages: 'ignore', autoClose: false },
      expected: { clientMessages: 'ignore', autoClose: { kind: 'off' } },
    },
    // #23: autoCloseStrategy picks the alarm or the lazy sweep; lazy has no interval
    {
      options: { autoCloseStrategy: 'alarm' },
      expected: { clientMessages: 'relay', autoClose: { kind: 'alarm', interval: 30_000, timeout: 60_000 } },
    },
    {
      options: { autoCloseStrategy: 'lazy' },
      expected: { clientMessages: 'relay', autoClose: { kind: 'lazy', timeout: 60_000 } },
    },
    {
      options: { autoCloseStrategy: 'lazy', autoClose: true, interval: 5, timeout: 7 },
      expected: { clientMessages: 'relay', autoClose: { kind: 'lazy', timeout: 7 } },
    },
    {
      options: { autoCloseStrategy: 'lazy', autoClose: false, timeout: 7 },
      expected: { clientMessages: 'relay', autoClose: { kind: 'off' } },
    },
    {
      options: { autoCloseStrategy: 'lazy', clientMessages: 'ignore' },
      expected: { clientMessages: 'ignore', autoClose: { kind: 'lazy', timeout: 60_000 } },
    },
  ] as const)('$options', ({ options, expected }) => {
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

  it('fault closes with 1011 "internal error"', () => {
    expect(closeFrame({ kind: 'fault' })).toEqual({ code: 1011, reason: 'internal error' });
  });

  // peer: echo the code and reason, but a code that ws.close() rejects in workerd (pinned in
  // the e2e test) becomes 1000: outside 1000-4999, and 1004 / 1005 / 1006 / 1015.
  it.each([
    { code: 0, expected: 1000 },
    { code: 999, expected: 1000 },
    { code: 1000, expected: 1000 },
    { code: 1001, expected: 1001 },
    { code: 1003, expected: 1003 },
    { code: 1004, expected: 1000 },
    { code: 1005, expected: 1000 },
    { code: 1006, expected: 1000 },
    { code: 1007, expected: 1007 },
    { code: 1011, expected: 1011 },
    { code: 1014, expected: 1014 },
    { code: 1015, expected: 1000 },
    { code: 1016, expected: 1016 },
    { code: 3000, expected: 3000 },
    { code: 4999, expected: 4999 },
    { code: 5000, expected: 1000 },
  ])('peer $code → $expected', ({ code, expected }) => {
    expect(closeFrame(peer(code, 'bye'))).toEqual({ code: expected, reason: 'bye' });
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
    {
      name: 'no sockets → idle',
      snap: { now: 7, alarm: armed(9), recent: KEYS_UNKNOWN, sockets: [] },
      expected: idle(armed(9), 7),
    },
    {
      name: 'only non-open sockets → idle',
      snap: { now: 7, alarm: UNKNOWN, recent: KEYS_UNKNOWN, sockets: [entry('a', false)] },
      expected: idle(UNKNOWN, 7),
    },
    {
      name: 'open sockets become open conns, in order, with lastSeenAt',
      snap: {
        now: 7,
        alarm: NONE,
        recent: KEYS_UNKNOWN,
        sockets: [entry('a', true, 1), entry('b', false), entry('c', true, 2, 5)],
      },
      expected: live([open('a', 1), open('c', 5)], [], NONE, 7),
    },
    {
      name: 'the stored keys are kept (idle)',
      snap: { now: 7, alarm: NONE, recent: stored('k1', 'k2'), sockets: [] },
      expected: idle(NONE, 7, stored('k1', 'k2')),
    },
    {
      name: 'the stored keys are kept (live)',
      snap: { now: 7, alarm: NONE, recent: stored('k1'), sockets: [entry('a', true, 1)] },
      expected: live([open('a', 1)], [], NONE, 7, stored('k1')),
    },
  ])('$name', ({ snap, expected }) => {
    expect(rebuild(snap)).toEqual(expected);
  });
});

type Row = { name: string; config?: RoomConfig; from: Room<S>; event: RoomEvent<S>; expected: Room<S> | 'same' };

const rows: Row[] = [
  // ---- idle
  {
    name: 'idle + connected → live with one greeting conn seen now, alarm kept',
    from: idle(armed(5), 100),
    event: { kind: 'connected', socket: 'a', uid: 'ua' },
    expected: live([greeting('a', 100, 'ua')], [], armed(5), 100),
  },
  { name: 'idle + greeted → same', from: idle(), event: { kind: 'greeted', socket: 'a' }, expected: 'same' },
  // a late rejection of onConnect for a socket that is gone: nothing to close
  {
    name: 'idle + greetFailed → same',
    from: idle(UNKNOWN),
    event: { kind: 'greetFailed', socket: 'a' },
    expected: 'same',
  },
  {
    name: 'idle + published → same',
    from: idle(),
    event: { kind: 'published', data: 'x', target: everyone },
    expected: 'same',
  },
  {
    name: 'idle + clientMessage (relay) → same',
    from: idle(),
    event: { kind: 'clientMessage', socket: 'a', data: 'x' },
    expected: 'same',
  },
  {
    name: 'idle + clientMessage (ignore) → same',
    config: ignoreConfig,
    from: idle(),
    event: { kind: 'clientMessage', socket: 'a', data: 'x' },
    expected: 'same',
  },
  { name: 'idle + sent → same', from: idle(), event: { kind: 'sent', socket: 'a' }, expected: 'same' },
  { name: 'idle + sendFailed → same', from: idle(), event: { kind: 'sendFailed', socket: 'a' }, expected: 'same' },
  // webSocketClose / webSocketError: the runtime no longer lists the socket, so the rebuilt room
  // lacks it; it is upserted as closing (uid unknown: ''), so that the close is still replied to
  {
    name: 'idle + peerClosed → live with that socket closing(peer), seen now, alarm kept',
    from: idle(UNKNOWN, 100),
    event: { kind: 'peerClosed', socket: 'a', code: 4001, reason: 'bye' },
    expected: live([closing('a', peer(4001, 'bye'), 100, '')], [], UNKNOWN, 100),
  },
  {
    name: 'idle + errored → live with that socket closing(fault), seen now, alarm kept',
    from: idle(armed(3), 100),
    event: { kind: 'errored', socket: 'a' },
    expected: live([closing('a', FAULT, 100, '')], [], armed(3), 100),
  },
  { name: 'idle + closeDone → same', from: idle(), event: { kind: 'closeDone', socket: 'a' }, expected: 'same' },
  { name: 'idle + alarmFired → same', from: idle(armed(1)), event: { kind: 'alarmFired' }, expected: 'same' },
  {
    name: 'idle + alarmSet → armed',
    from: idle(NONE, 3),
    event: { kind: 'alarmSet', at: 9 },
    expected: idle(armed(9), 3),
  },

  // ---- live: connected
  {
    name: 'live + connected (new socket) → appended as greeting, seen now',
    from: live([open('a', 1)], [to('a', 'x')], armed(2), 100),
    event: { kind: 'connected', socket: 'b', uid: 'ub' },
    expected: live([open('a', 1), greeting('b', 100, 'ub')], [to('a', 'x')], armed(2), 100),
  },
  {
    name: 'live + connected (already rebuilt) → replaced in place as greeting',
    from: live([open('a', 1, 'old'), open('b', 2)], [], NONE, 100),
    event: { kind: 'connected', socket: 'a', uid: 'new' },
    expected: live([greeting('a', 100, 'new'), open('b', 2)], [], NONE, 100),
  },

  // ---- live: greeted / greetFailed (#26)
  {
    name: 'live + greeted → that greeting conn open, the others and the outbox kept',
    from: live([greeting('a', 7), greeting('b', 8), open('c')], [to('c', 'x')], armed(2), 100),
    event: { kind: 'greeted', socket: 'a' },
    expected: live([open('a', 7), greeting('b', 8), open('c')], [to('c', 'x')], armed(2), 100),
  },
  {
    name: 'live + greeted for an open conn → same',
    from: live([open('a')]),
    event: { kind: 'greeted', socket: 'a' },
    expected: 'same',
  },
  {
    name: 'live + greeted for a closing conn → same',
    from: live([closing('a', peer(4001, 'bye'))]),
    event: { kind: 'greeted', socket: 'a' },
    expected: 'same',
  },
  {
    name: 'live + greeted for an unknown socket → same',
    from: live([greeting('a')]),
    event: { kind: 'greeted', socket: 'z' },
    expected: 'same',
  },
  {
    name: 'live + greetFailed (sync throw) → that greeting conn closing(fault), the others kept',
    from: live([greeting('a', 7), open('b')], [to('b', 'x')], armed(2), 100),
    event: { kind: 'greetFailed', socket: 'a' },
    expected: live([closing('a', FAULT, 7), open('b')], [to('b', 'x')], armed(2), 100),
  },
  {
    name: 'live + greetFailed (later rejection) → that open conn closing(fault), its deliveries dropped',
    from: live([open('a', 7), open('b')], [to('a', '1'), to('b', '2')], UNKNOWN, 100),
    event: { kind: 'greetFailed', socket: 'a' },
    expected: live([closing('a', FAULT, 7), open('b')], [to('b', '2')], UNKNOWN, 100),
  },
  {
    name: 'live + greetFailed for a closing conn → same: the first cause wins',
    from: live([closing('a', peer(4001, 'bye')), open('b')]),
    event: { kind: 'greetFailed', socket: 'a' },
    expected: 'same',
  },
  {
    name: 'live + greetFailed for an unknown socket → same, not upserted',
    from: live([open('a')], [to('a', '1')], UNKNOWN),
    event: { kind: 'greetFailed', socket: 'z' },
    expected: 'same',
  },
  {
    name: 'live + published → a greeting conn gets nothing until it is greeted',
    from: live([greeting('a'), open('b')]),
    event: { kind: 'published', data: 'x', target: everyone },
    expected: live([greeting('a'), open('b')], [to('b', 'x')]),
  },
  {
    name: 'live + clientMessage (relay) → a greeting conn gets nothing until it is greeted',
    from: live([greeting('a'), open('b')]),
    event: { kind: 'clientMessage', socket: 'b', data: 'hi' },
    expected: live([greeting('a'), open('b')], [to('b', 'hi')]),
  },
  {
    name: 'live + alarmFired → a stale greeting conn is not swept (it is greeted within the same dispatch)',
    from: live([greeting('a', 0), open('b', 0)], [], NONE, 100),
    event: { kind: 'alarmFired' },
    expected: live([greeting('a', 0), stale('b', 0)], [], NONE, 100),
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
  {
    name: 'live + clientMessage (relay, autoClose off) → relayed, appended after the pending outbox',
    config: offConfig,
    from: live([open('a'), open('b')], [to('b', '0')]),
    event: { kind: 'clientMessage', socket: 'b', data: 'hi' },
    expected: live([open('a'), open('b')], [to('b', '0'), to('a', 'hi'), to('b', 'hi')]),
  },
  // #22: in ignore mode a client frame reaches no socket, the sender included
  {
    name: 'live + clientMessage (ignore) → same',
    config: ignoreConfig,
    from: live([open('a'), stale('b'), open('c')], [to('c', '0')]),
    event: { kind: 'clientMessage', socket: 'a', data: 'hi' },
    expected: 'same',
  },
  {
    name: 'live + clientMessage (ignore, autoClose off) → same',
    config: ignoreOffConfig,
    from: live([open('a')]),
    event: { kind: 'clientMessage', socket: 'a', data: 'hi' },
    expected: 'same',
  },
  {
    name: 'live + published (ignore) → still delivered: ignore only governs client frames',
    config: ignoreConfig,
    from: live([open('a'), open('b')]),
    event: { kind: 'published', data: 'x', target: everyone },
    expected: live([open('a'), open('b')], [to('a', 'x'), to('b', 'x')]),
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

  // ---- live: sendFailed (#24)
  {
    name: 'live + sendFailed → that conn closing(fault), all its deliveries dropped, the others stay',
    from: live([open('a'), open('b')], [to('a', '1'), to('b', '2'), to('a', '3'), to('b', '4')]),
    event: { kind: 'sendFailed', socket: 'a' },
    expected: live([closing('a', FAULT), open('b')], [to('b', '2'), to('b', '4')]),
  },
  {
    name: 'live + sendFailed for an unknown socket → same',
    from: live([open('a')], [to('a', '1')]),
    event: { kind: 'sendFailed', socket: 'z' },
    expected: 'same',
  },

  // ---- live: peerClosed / errored / closeDone
  {
    name: 'live + peerClosed (listed) → that conn closing(peer), its deliveries dropped, others kept',
    from: live([open('a', 1), open('b')], [to('a', '1'), to('b', '2'), to('a', '3')], UNKNOWN, 100),
    event: { kind: 'peerClosed', socket: 'a', code: 1001, reason: 'bye' },
    expected: live([closing('a', peer(1001, 'bye'), 1), open('b')], [to('b', '2')], UNKNOWN, 100),
  },
  {
    name: 'live + peerClosed (not listed) → appended closing(peer), seen now, uid unknown',
    from: live([open('a')], [to('a', '1')], UNKNOWN, 100),
    event: { kind: 'peerClosed', socket: 'z', code: 1005, reason: '' },
    expected: live([open('a'), closing('z', peer(1005, ''), 100, '')], [to('a', '1')], UNKNOWN, 100),
  },
  {
    name: 'live + errored (listed) → that conn closing(fault), its deliveries dropped, others kept',
    from: live([open('a'), open('b', 2)], [to('a', '1'), to('b', '2')], UNKNOWN, 100),
    event: { kind: 'errored', socket: 'b' },
    expected: live([open('a'), closing('b', FAULT, 2)], [to('a', '1')], UNKNOWN, 100),
  },
  {
    name: 'live + errored (not listed) → appended closing(fault), seen now, uid unknown',
    from: live([open('a')], [], UNKNOWN, 100),
    event: { kind: 'errored', socket: 'z' },
    expected: live([open('a'), closing('z', FAULT, 100, '')], [], UNKNOWN, 100),
  },
  {
    name: 'live + closeDone → conn and its deliveries dropped',
    from: live([stale('a'), open('b')], [to('b', '2')], NONE, 100),
    event: { kind: 'closeDone', socket: 'a' },
    expected: live([open('b')], [to('b', '2')], NONE, 100),
  },
  {
    name: 'live + closeDone for a conn that still has deliveries → those are dropped too',
    from: live([open('a'), open('b')], [to('a', '1'), to('b', '2')], NONE, 100),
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

  // ---- lazy strategy (#23): at now = 100 with timeout 60, lastSeenAt 40 is stale and 41 is not.
  // A stale open conn is closed (1000 "idle timeout") before anything is enqueued.
  {
    name: 'lazy + published → stale open conns closing first, they get nothing, the others do',
    config: lazyConfig,
    from: live([open('a', 40), open('b', 41), open('c', 0)], [], NONE, 100),
    event: { kind: 'published', data: 'x', target: everyone },
    expected: live([stale('a', 40), open('b', 41), stale('c', 0)], [to('b', 'x')], NONE, 100),
  },
  {
    name: 'lazy + published → the pending deliveries of a swept conn are dropped',
    config: lazyConfig,
    from: live([open('a', 40), open('b', 41)], [to('a', '0'), to('b', '0')], UNKNOWN, 100),
    event: { kind: 'published', data: 'x', target: everyone },
    expected: live([stale('a', 40), open('b', 41)], [to('b', '0'), to('b', 'x')], UNKNOWN, 100),
  },
  {
    name: 'lazy + published → a stale conn outside the target (excludes, uid) is swept too',
    config: lazyConfig,
    from: live([open('a', 0), open('b', 0), open('c', 41)], [], NONE, 100),
    event: { kind: 'published', data: 'x', target: { uid: ['ub', 'uc'], excludes: ['b'] } },
    expected: live([stale('a', 0), stale('b', 0), open('c', 41)], [to('c', 'x')], NONE, 100),
  },
  {
    name: 'lazy + published → greeting and closing conns are not swept, a closing conn keeps its cause',
    config: lazyConfig,
    from: live([greeting('a', 0), closing('b', peer(4001, 'bye'), 0), closing('c', FAULT, 0), open('d', 41)]),
    event: { kind: 'published', data: 'x', target: everyone },
    expected: live(
      [greeting('a', 0), closing('b', peer(4001, 'bye'), 0), closing('c', FAULT, 0), open('d', 41)],
      [to('d', 'x')],
    ),
  },
  {
    name: 'lazy + published, nothing stale → delivered as with the alarm',
    config: lazyConfig,
    from: live([open('a', 41)], [], NONE, 100),
    event: { kind: 'published', data: 'x', target: everyone },
    expected: live([open('a', 41)], [to('a', 'x')], NONE, 100),
  },
  {
    name: 'lazy + clientMessage (relay) → stale conns closing, the sender included if stale',
    config: lazyConfig,
    from: live([open('a', 40), open('b', 41)], [], NONE, 100),
    event: { kind: 'clientMessage', socket: 'a', data: 'hi' },
    expected: live([stale('a', 40), open('b', 41)], [to('b', 'hi')], NONE, 100),
  },
  {
    name: 'lazy + clientMessage (ignore) → stale conns closing, nothing enqueued',
    config: lazyIgnoreConfig,
    from: live([open('a', 40), open('b', 41)], [to('a', '0'), to('b', '0')], NONE, 100),
    event: { kind: 'clientMessage', socket: 'b', data: 'hi' },
    expected: live([stale('a', 40), open('b', 41)], [to('b', '0')], NONE, 100),
  },
  {
    name: 'lazy + clientMessage (ignore), nothing stale → same',
    config: lazyIgnoreConfig,
    from: live([open('a', 41)], [to('a', '0')], NONE, 100),
    event: { kind: 'clientMessage', socket: 'a', data: 'hi' },
    expected: 'same',
  },
  {
    name: 'lazy + connected (new socket) → appended as greeting, then stale conns closing',
    config: lazyConfig,
    from: live([open('a', 40), open('b', 41)], [to('a', '0')], NONE, 100),
    event: { kind: 'connected', socket: 'c', uid: 'uc' },
    expected: live([stale('a', 40), open('b', 41), greeting('c', 100, 'uc')], [], NONE, 100),
  },
  {
    name: 'lazy + connected (already rebuilt, stale) → replaced as greeting, not swept',
    config: lazyConfig,
    from: live([open('a', 0, 'old'), open('b', 0)], [], NONE, 100),
    event: { kind: 'connected', socket: 'a', uid: 'new' },
    expected: live([greeting('a', 100, 'new'), stale('b', 0)], [], NONE, 100),
  },
  {
    name: 'lazy + connected on idle → one greeting conn',
    config: lazyConfig,
    from: idle(NONE, 100),
    event: { kind: 'connected', socket: 'a', uid: 'ua' },
    expected: live([greeting('a', 100, 'ua')], [], NONE, 100),
  },
  {
    name: 'lazy + alarmFired → same: the lazy strategy never sweeps on the alarm',
    config: lazyConfig,
    from: live([open('a', 0)], [], NONE, 100),
    event: { kind: 'alarmFired' },
    expected: 'same',
  },
  {
    name: 'lazy + alarmFired on idle → same',
    config: lazyConfig,
    from: idle(armed(1)),
    event: { kind: 'alarmFired' },
    expected: 'same',
  },
  {
    name: 'lazy + sent → no sweep: only connected / published / clientMessage sweep',
    config: lazyConfig,
    from: live([open('a', 0), open('b', 41)], [to('b', '1')], NONE, 100),
    event: { kind: 'sent', socket: 'b' },
    expected: live([open('a', 0), open('b', 41)], [], NONE, 100),
  },
  // negative controls: with the alarm or with autoClose off, these events do not sweep
  {
    name: 'alarm + published → a stale open conn still receives until the alarm fires',
    from: live([open('a', 0)], [], NONE, 100),
    event: { kind: 'published', data: 'x', target: everyone },
    expected: live([open('a', 0)], [to('a', 'x')], NONE, 100),
  },
  {
    name: 'alarm + clientMessage (ignore) with a stale conn → same',
    config: ignoreConfig,
    from: live([open('a', 0)], [], NONE, 100),
    event: { kind: 'clientMessage', socket: 'a', data: 'hi' },
    expected: 'same',
  },
  {
    name: 'alarm + connected with a stale conn → not swept',
    from: live([open('a', 0)], [], NONE, 100),
    event: { kind: 'connected', socket: 'b', uid: 'ub' },
    expected: live([open('a', 0), greeting('b', 100, 'ub')], [], NONE, 100),
  },
  {
    name: 'off + published → a stale open conn still receives',
    config: offConfig,
    from: live([open('a', 0)], [], NONE, 100),
    event: { kind: 'published', data: 'x', target: everyone },
    expected: live([open('a', 0)], [to('a', 'x')], NONE, 100),
  },
  {
    name: 'off + clientMessage (ignore) with a stale conn → same',
    config: ignoreOffConfig,
    from: live([open('a', 0)], [], NONE, 100),
    event: { kind: 'clientMessage', socket: 'a', data: 'hi' },
    expected: 'same',
  },
  {
    name: 'off + connected with a stale conn → not swept',
    config: offConfig,
    from: live([open('a', 0)], [], NONE, 100),
    event: { kind: 'connected', socket: 'b', uid: 'ub' },
    expected: live([open('a', 0), greeting('b', 100, 'ub')], [], NONE, 100),
  },

  // ---- idempotency keys (broadcast's idempotencyKey; automatic retries)
  {
    name: 'idle + publishedOnce, keys unknown → same (the driver always reads them first)',
    from: idle(),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'k', digest: DX },
    expected: 'same',
  },
  {
    name: 'idle + publishedOnce, new key → the key is remembered (unsaved), nothing to deliver',
    from: idle(armed(3), 100, stored('a')),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'k', digest: DX },
    expected: idle(armed(3), 100, unsaved('a', 'k')),
  },
  {
    name: 'idle + publishedOnce, stored key, same message → same (a duplicate)',
    from: idle(NONE, 100, stored('a', 'k')),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'k', digest: DX },
    expected: 'same',
  },
  {
    name: 'idle + publishedOnce, unsaved key → same',
    from: idle(NONE, 100, unsaved('k')),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'k', digest: DX },
    expected: 'same',
  },
  {
    name: 'idle + remembered, unsaved → stored',
    from: idle(armed(3), 100, unsaved('a', 'k')),
    event: { kind: 'remembered' },
    expected: idle(armed(3), 100, stored('a', 'k')),
  },
  {
    name: 'idle + remembered, stored → same',
    from: idle(NONE, 100, stored('k')),
    event: { kind: 'remembered' },
    expected: 'same',
  },
  { name: 'idle + remembered, unknown → same', from: idle(), event: { kind: 'remembered' }, expected: 'same' },
  {
    name: 'live + publishedOnce, keys unknown → same',
    from: live([open('a')]),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'k', digest: DX },
    expected: 'same',
  },
  {
    name: 'live + publishedOnce, new key → remembered (unsaved) and delivered like published',
    from: live([open('a'), stale('b'), open('c')], [to('a', 'old')], armed(2), 100, stored('z')),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'k', digest: DX },
    expected: live(
      [open('a'), stale('b'), open('c')],
      [to('a', 'old'), to('a', 'x'), to('c', 'x')],
      armed(2),
      100,
      unsaved('z', 'k'),
    ),
  },
  {
    name: 'live + publishedOnce, new key appended to unsaved keys, with uid and excludes',
    from: live([open('a'), open('b'), open('c')], [], NONE, 100, unsaved('z')),
    event: { kind: 'publishedOnce', data: 'x', target: { uid: ['ua', 'ub'], excludes: ['a'] }, key: 'k', digest: DX },
    expected: live([open('a'), open('b'), open('c')], [to('b', 'x')], NONE, 100, unsaved('z', 'k')),
  },
  {
    name: 'live + publishedOnce, stored key, same message → same: nothing delivered',
    from: live([open('a'), open('b')], [], NONE, 100, stored('k', 'z')),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'k', digest: DX },
    expected: 'same',
  },
  {
    name: 'live + publishedOnce, unsaved key → same',
    from: live([open('a')], [to('a', 'x')], NONE, 100, unsaved('k')),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'k', digest: DX },
    expected: 'same',
  },
  {
    name: 'lazy + publishedOnce, new key → stale conns swept before the delivery',
    config: lazyConfig,
    from: live([open('a', 0), open('b', 41)], [to('a', 'old')], NONE, 100, stored()),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'k', digest: DX },
    expected: live([stale('a', 0), open('b', 41)], [to('b', 'x')], NONE, 100, unsaved('k')),
  },
  {
    name: 'lazy + publishedOnce, seen key → same: a duplicate does not even sweep',
    config: lazyConfig,
    from: live([open('a', 0), open('b', 41)], [], NONE, 100, stored('k')),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'k', digest: DX },
    expected: 'same',
  },
  {
    name: 'publishedOnce with MAX_RECENT_KEYS - 1 keys stored → all kept, the new one last',
    from: idle(NONE, 100, stored(...FULL.slice(1))),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'new', digest: DX },
    expected: idle(NONE, 100, unsaved(...FULL.slice(1), 'new')),
  },
  {
    name: 'publishedOnce with MAX_RECENT_KEYS keys stored → the oldest is evicted',
    from: idle(NONE, 100, stored(...FULL)),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'new', digest: DX },
    expected: idle(NONE, 100, unsaved(...FULL.slice(1), 'new')),
  },
  {
    name: 'publishedOnce, an evicted key is new again',
    from: idle(NONE, 100, stored(...FULL.slice(1), 'new')),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'k0', digest: DX },
    expected: idle(NONE, 100, unsaved(...FULL.slice(2), 'new', 'k0')),
  },
  // ---- key conflicts: the same key with another message (or a legacy plain key) is refused
  {
    name: 'idle + publishedOnce, stored key, another message → refused, the keys unchanged',
    from: idle(armed(3), 100, stored('a', 'k')),
    event: { kind: 'publishedOnce', data: 'y', target: everyone, key: 'k', digest: DY },
    expected: idle(armed(3), 100, stored('a', 'k'), ['k']),
  },
  {
    name: 'idle + publishedOnce, unsaved key, another message → refused, still unsaved',
    from: idle(NONE, 100, unsaved('k')),
    event: { kind: 'publishedOnce', data: 'y', target: everyone, key: 'k', digest: DY },
    expected: idle(NONE, 100, unsaved('k'), ['k']),
  },
  {
    name: 'idle + publishedOnce, a legacy plain key → refused (its message is unknown)',
    from: idle(NONE, 100, stored(legacy('k'), 'a')),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'k', digest: DX },
    expected: idle(NONE, 100, stored(legacy('k'), 'a'), ['k']),
  },
  {
    name: 'idle + publishedOnce, another refusal pending → appended after it',
    from: idle(NONE, 100, stored('k', 'j'), ['j']),
    event: { kind: 'publishedOnce', data: 'y', target: everyone, key: 'k', digest: DY },
    expected: idle(NONE, 100, stored('k', 'j'), ['j', 'k']),
  },
  {
    name: 'idle + publishedOnce, a new key with a stored message → remembered (only the key dedups)',
    from: idle(NONE, 100, stored('k')),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'j', digest: DX },
    expected: idle(NONE, 100, unsaved('k', 'j')),
  },
  {
    name: 'idle + publishedOnce, a new key next to a legacy one → remembered with its digest',
    from: idle(NONE, 100, stored(legacy('a'))),
    event: { kind: 'publishedOnce', data: 'y', target: everyone, key: 'k', digest: DY },
    expected: idle(NONE, 100, unsaved(legacy('a'), e('k', DY))),
  },
  {
    name: 'idle + refused → the refusal is gone',
    from: idle(NONE, 100, stored('k'), ['k']),
    event: { kind: 'refused', key: 'k' },
    expected: idle(NONE, 100, stored('k')),
  },
  {
    name: 'idle + refused, the same key refused twice → only the first is gone',
    from: idle(NONE, 100, stored('k', 'j'), ['k', 'j', 'k']),
    event: { kind: 'refused', key: 'k' },
    expected: idle(NONE, 100, stored('k', 'j'), ['j', 'k']),
  },
  {
    name: 'idle + refused, not pending → same',
    from: idle(NONE, 100, stored('k'), ['j']),
    event: { kind: 'refused', key: 'k' },
    expected: 'same',
  },
  {
    name: 'live + publishedOnce, keys unknown, another message → same (never refused unread)',
    from: live([open('a')]),
    event: { kind: 'publishedOnce', data: 'y', target: everyone, key: 'k', digest: DY },
    expected: 'same',
  },
  {
    name: 'live + publishedOnce, stored key, another message → refused: nothing delivered or written',
    from: live([open('a'), open('b')], [to('a', 'old')], armed(2), 100, stored('k', 'z')),
    event: { kind: 'publishedOnce', data: 'y', target: everyone, key: 'k', digest: DY },
    expected: live([open('a'), open('b')], [to('a', 'old')], armed(2), 100, stored('k', 'z'), ['k']),
  },
  {
    name: 'live + publishedOnce, unsaved key with a digest, another message → refused',
    from: live([open('a')], [to('a', 'x')], NONE, 100, unsaved(e('k', DY))),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'k', digest: DX },
    expected: live([open('a')], [to('a', 'x')], NONE, 100, unsaved(e('k', DY)), ['k']),
  },
  {
    name: 'live + publishedOnce, a legacy plain key → refused',
    from: live([open('a')], [], NONE, 100, stored('z', legacy('k'))),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'k', digest: DX },
    expected: live([open('a')], [], NONE, 100, stored('z', legacy('k')), ['k']),
  },
  {
    name: 'live + publishedOnce, another refusal pending → appended after it',
    from: live([open('a')], [], NONE, 100, stored('k'), ['j']),
    event: { kind: 'publishedOnce', data: 'y', target: everyone, key: 'k', digest: DY },
    expected: live([open('a')], [], NONE, 100, stored('k'), ['j', 'k']),
  },
  {
    name: 'lazy + publishedOnce, a conflict → refused, no sweep',
    config: lazyConfig,
    from: live([open('a', 0), open('b', 41)], [], NONE, 100, stored('k')),
    event: { kind: 'publishedOnce', data: 'y', target: everyone, key: 'k', digest: DY },
    expected: live([open('a', 0), open('b', 41)], [], NONE, 100, stored('k'), ['k']),
  },
  {
    name: 'live + publishedOnce, a new key with a stored message → delivered',
    from: live([open('a')], [], NONE, 100, stored('k')),
    event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'j', digest: DX },
    expected: live([open('a')], [to('a', 'x')], NONE, 100, unsaved('k', 'j')),
  },
  {
    name: 'live + publishedOnce, a new key keeps a pending refusal',
    from: live([open('a')], [], NONE, 100, stored('k'), ['k']),
    event: { kind: 'publishedOnce', data: 'y', target: everyone, key: 'j', digest: DY },
    expected: live([open('a')], [to('a', 'y')], NONE, 100, unsaved('k', e('j', DY)), ['k']),
  },
  {
    name: 'live + refused → the refusal is gone, the rest kept',
    from: live([open('a')], [to('a', 'x')], armed(2), 100, unsaved('k'), ['k']),
    event: { kind: 'refused', key: 'k' },
    expected: live([open('a')], [to('a', 'x')], armed(2), 100, unsaved('k')),
  },
  {
    name: 'live + refused, the same key refused twice → only the first is gone',
    from: live([open('a')], [], NONE, 100, stored('k'), ['k', 'k']),
    event: { kind: 'refused', key: 'k' },
    expected: live([open('a')], [], NONE, 100, stored('k'), ['k']),
  },
  {
    name: 'live + refused, not pending → same',
    from: live([open('a')], [], NONE, 100, stored('k')),
    event: { kind: 'refused', key: 'k' },
    expected: 'same',
  },
  // every other edge keeps the refusals
  {
    name: 'refusals kept: idle + connected',
    from: idle(NONE, 100, stored('k'), ['k']),
    event: { kind: 'connected', socket: 'a', uid: 'ua' },
    expected: live([greeting('a', 100, 'ua')], [], NONE, 100, stored('k'), ['k']),
  },
  {
    name: 'refusals kept: idle + errored (upserted)',
    from: idle(NONE, 100, stored('k'), ['k']),
    event: { kind: 'errored', socket: 'a' },
    expected: live([closing('a', FAULT, 100, '')], [], NONE, 100, stored('k'), ['k']),
  },
  {
    name: 'refusals kept: live + closeDone of the last conn → idle',
    from: live([closing('a', FAULT)], [], armed(1), 100, stored('k'), ['k']),
    event: { kind: 'closeDone', socket: 'a' },
    expected: idle(armed(1), 100, stored('k'), ['k']),
  },
  {
    name: 'refusals kept: live + remembered',
    from: live([open('a')], [], NONE, 100, unsaved('j'), ['k']),
    event: { kind: 'remembered' },
    expected: live([open('a')], [], NONE, 100, stored('j'), ['k']),
  },
  {
    name: 'refusals kept: live + sendFailed',
    from: live([open('a'), open('b')], [to('a', 'x')], NONE, 100, stored('k'), ['k']),
    event: { kind: 'sendFailed', socket: 'a' },
    expected: live([closing('a', FAULT), open('b')], [], NONE, 100, stored('k'), ['k']),
  },
  {
    name: 'live + remembered, unsaved → stored, conns and outbox kept',
    from: live([open('a')], [to('a', 'x')], armed(2), 100, unsaved('k')),
    event: { kind: 'remembered' },
    expected: live([open('a')], [to('a', 'x')], armed(2), 100, stored('k')),
  },
  {
    name: 'live + remembered, stored → same',
    from: live([open('a')], [], NONE, 100, stored('k')),
    event: { kind: 'remembered' },
    expected: 'same',
  },
  {
    name: 'live + remembered, unknown → same',
    from: live([open('a')]),
    event: { kind: 'remembered' },
    expected: 'same',
  },
  // every other edge keeps the keys
  {
    name: 'keys kept: idle + connected',
    from: idle(NONE, 100, unsaved('k')),
    event: { kind: 'connected', socket: 'a', uid: 'ua' },
    expected: live([greeting('a', 100, 'ua')], [], NONE, 100, unsaved('k')),
  },
  {
    name: 'keys kept: idle + peerClosed',
    from: idle(NONE, 100, unsaved('k')),
    event: { kind: 'peerClosed', socket: 'a', code: 1000, reason: '' },
    expected: live([closing('a', peer(1000, ''), 100, '')], [], NONE, 100, unsaved('k')),
  },
  {
    name: 'keys kept: live + published (an unkeyed broadcast neither checks nor adds a key)',
    from: live([open('a')], [], NONE, 100, stored('k')),
    event: { kind: 'published', data: 'x', target: everyone },
    expected: live([open('a')], [to('a', 'x')], NONE, 100, stored('k')),
  },
  {
    name: 'keys kept: live + sendFailed (the room empties)',
    from: live([open('a')], [to('a', 'x')], NONE, 100, unsaved('k')),
    event: { kind: 'sendFailed', socket: 'a' },
    expected: live([closing('a', FAULT)], [], NONE, 100, unsaved('k')),
  },
  {
    name: 'keys kept: live + closeDone of the last conn → idle',
    from: live([closing('a', FAULT)], [], armed(1), 100, unsaved('k')),
    event: { kind: 'closeDone', socket: 'a' },
    expected: idle(armed(1), 100, unsaved('k')),
  },
  {
    name: 'keys kept: live + greeted',
    from: live([greeting('a')], [], NONE, 100, unsaved('k')),
    event: { kind: 'greeted', socket: 'a' },
    expected: live([open('a', 100)], [], NONE, 100, unsaved('k')),
  },
  {
    name: 'keys kept: live + errored (upserted)',
    from: live([open('a')], [], NONE, 100, stored('k')),
    event: { kind: 'errored', socket: 'b' },
    expected: live([open('a'), closing('b', FAULT, 100, '')], [], NONE, 100, stored('k')),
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

  it.each(rows)('settles when every send fails, after: $name', ({ config = alarmConfig, from, event }) => {
    const machine = createRoomMachine<S>(config);
    const settled = settle(machine.transition(from, event), machine, failSends);
    expect(machine.fx(settled)).toEqual([]);
  });

  it.each(rows)('settles when every onConnect throws, after: $name', ({ config = alarmConfig, from, event }) => {
    const machine = createRoomMachine<S>(config);
    const settled = settle(machine.transition(from, event), machine, failGreets);
    expect(machine.fx(settled)).toEqual([]);
  });
});

describe('fx', () => {
  it.each<{ name: string; config?: RoomConfig; room: Room<S>; expected: RoomEffect<S>[] }>([
    { name: 'idle, no alarm', room: idle(NONE), expected: [] },
    // a keyed broadcast to an empty room still remembers its key
    {
      name: 'idle, unsaved keys → remember them',
      room: idle(NONE, 100, unsaved('a', 'k')),
      expected: [{ kind: 'remember', entries: entries('a', 'k') }],
    },
    { name: 'idle, stored keys → nothing', room: idle(NONE, 100, stored('k')), expected: [] },
    // a conflict is reported first: no I/O, the driver records it and rejects the call
    {
      name: 'idle, refusals → refuse each, in order, before remember',
      room: idle(NONE, 100, unsaved('a'), ['k', 'j']),
      expected: [
        { kind: 'refuse', key: 'k' },
        { kind: 'refuse', key: 'j' },
        { kind: 'remember', entries: entries('a') },
      ],
    },
    {
      name: 'live, refusals → refuse first, then remember, closes, greets, sends, alarm',
      room: live([greeting('a'), stale('b'), open('c')], [to('c', '1')], NONE, 100, unsaved('z'), ['k']),
      expected: [
        { kind: 'refuse', key: 'k' },
        { kind: 'remember', entries: entries('z') },
        { kind: 'close', socket: 'b', code: 1000, reason: 'idle timeout' },
        { kind: 'greet', socket: 'a' },
        { kind: 'send', socket: 'c', data: '1' },
        { kind: 'setAlarm', at: 130 },
      ],
    },
    {
      name: 'live, a legacy entry is remembered as stored (a plain key)',
      room: live([open('c')], [], armed(1), 100, unsaved(legacy('a'), 'k')),
      expected: [{ kind: 'remember', entries: ['a', e('k')] }],
    },
    {
      name: 'live, unsaved keys: remember first, so the sends wait for it (output gate)',
      room: live([greeting('a'), stale('b'), open('c')], [to('c', '1')], NONE, 100, unsaved('k')),
      expected: [
        { kind: 'remember', entries: entries('k') },
        { kind: 'close', socket: 'b', code: 1000, reason: 'idle timeout' },
        { kind: 'greet', socket: 'a' },
        { kind: 'send', socket: 'c', data: '1' },
        { kind: 'setAlarm', at: 130 },
      ],
    },
    {
      name: 'live, stored keys → no remember',
      room: live([open('c')], [to('c', '1')], armed(1), 100, stored('k')),
      expected: [{ kind: 'send', socket: 'c', data: '1' }],
    },
    // An empty room never deletes the alarm: it may be a subclass's own (as on main, the next
    // alarm() closes nothing and does not re-arm). Unknown is the case of every sync handler.
    { name: 'idle, armed → nothing', room: idle(armed(1)), expected: [] },
    { name: 'idle, unknown → nothing', room: idle(UNKNOWN), expected: [] },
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
    {
      name: 'live: a peer close is replied with its normalized code, a fault with 1011',
      room: live([closing('a', peer(4001, 'bye')), closing('b', FAULT), closing('c', peer(1005, ''))], [], UNKNOWN),
      expected: [
        { kind: 'close', socket: 'a', code: 4001, reason: 'bye' },
        { kind: 'close', socket: 'b', code: 1011, reason: 'internal error' },
        { kind: 'close', socket: 'c', code: 1000, reason: '' },
      ],
    },
    {
      name: 'live: close, then greet, then send, then setAlarm (#26)',
      room: live([greeting('a'), stale('b'), open('c'), greeting('d')], [to('c', '1')], NONE, 100),
      expected: [
        { kind: 'close', socket: 'b', code: 1000, reason: 'idle timeout' },
        { kind: 'greet', socket: 'a' },
        { kind: 'greet', socket: 'd' },
        { kind: 'send', socket: 'c', data: '1' },
        { kind: 'setAlarm', at: 130 },
      ],
    },
    {
      name: 'live, only greeting conns → greet, and setAlarm (a greeting conn is not closing)',
      room: live([greeting('a')], [], NONE, 100),
      expected: [
        { kind: 'greet', socket: 'a' },
        { kind: 'setAlarm', at: 130 },
      ],
    },
    {
      name: 'live, greeting, autoClose off → greet only',
      config: offConfig,
      room: live([greeting('a')], [], NONE, 100),
      expected: [{ kind: 'greet', socket: 'a' }],
    },
    { name: 'live, armed → no setAlarm', room: live([open('a')], [], armed(5)), expected: [] },
    { name: 'live, unknown → no setAlarm', room: live([open('a')], [], UNKNOWN), expected: [] },
    { name: 'live, autoClose off → no setAlarm', config: offConfig, room: live([open('a')], [], NONE), expected: [] },
    // #23: the lazy strategy never touches the alarm (a subclass's own alarm survives)
    { name: 'idle, armed, lazy → nothing', config: lazyConfig, room: idle(armed(1)), expected: [] },
    { name: 'idle, unknown, lazy → nothing', config: lazyConfig, room: idle(UNKNOWN), expected: [] },
    { name: 'live, none, lazy → no setAlarm', config: lazyConfig, room: live([open('a')], [], NONE), expected: [] },
    {
      name: 'live, lazy: a swept conn is closed with 1000 "idle timeout", then the sends',
      config: lazyConfig,
      room: live([stale('a'), open('b')], [to('b', 'x')], NONE, 100),
      expected: [
        { kind: 'close', socket: 'a', code: 1000, reason: 'idle timeout' },
        { kind: 'send', socket: 'b', data: 'x' },
      ],
    },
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
  const manyStale = (n: number) =>
    Array.from({ length: n }, (_, i) => stale(`s${i}`)) as unknown as [Conn<S>, ...Conn<S>[]];

  // A fixed cap (a review flagged 10 000) would abort a broadcast mid-delivery in a larger room.
  it('delivers one broadcast to 12 000 sockets without RoomDidNotSettleError', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    const conns = many(12_000);
    const room = machine.transition(live(conns, [], armed(1)), { kind: 'published', data: 'x', target: everyone });
    const delivered = new Set<S>();
    const settled = settle(room, machine, (effect) => {
      if (effect.kind === 'send') delivered.add(effect.socket);
      return complete(effect);
    });
    expect(delivered.size).toBe(12_000);
    expect(settled).toEqual(live(conns, [], armed(1)));
  }, 60_000);

  // The bound is 2 * fx(room).length, read from the room settle starts from: a run that never
  // completes anything is called exactly that many times, whatever the room's size.
  it.each<{ name: string; config?: RoomConfig; room: Room<S>; pending: number }>([
    { name: 'one send', room: live([open('a')], [to('a', '1')], armed(1)), pending: 1 },
    {
      name: 'close, greet, two sends and setAlarm',
      room: live([stale('a'), greeting('b'), open('c')], [to('c', '1'), to('c', '2')], NONE),
      pending: 5,
    },
    { name: '300 closes', room: live(manyStale(300), [], UNKNOWN), pending: 300 },
    {
      name: '6 000 sends (bound 12 000, above a fixed 10 000 cap)',
      room: live(
        many(1),
        Array.from({ length: 6_000 }, (_, i) => to('s0', `${i}`)),
        armed(1),
      ),
      pending: 6_000,
    },
  ])(
    'derives the bound from fx(room): $name',
    ({ config = alarmConfig, room, pending }) => {
      const machine = createRoomMachine<S>(config);
      expect(machine.fx(room)).toHaveLength(pending);
      let calls = 0;
      // a completion for a socket the room does not know: it removes nothing
      const stuck = () => {
        calls++;
        return { kind: 'sent', socket: 'nobody' } as const;
      };
      expect(() => settle(room, machine, stuck)).toThrow(new RoomDidNotSettleError(2 * pending));
      expect(calls).toBe(2 * pending);
    },
    60_000,
  );

  // The bound is tight: when every send fails, n sends take exactly 2n steps (send, close).
  it.each([1, 2, 50])('uses the whole bound when all %i sends fail', (n) => {
    const machine = createRoomMachine<S>(offConfig);
    const room = machine.transition(live(many(n), [], NONE), { kind: 'published', data: 'x', target: everyone });
    expect(machine.fx(room)).toHaveLength(n);
    let steps = 0;
    const settled = settle(room, machine, (effect) => {
      steps++;
      return failSends(effect);
    });
    expect(steps).toBe(2 * n);
    expect(settled).toEqual(idle(NONE));
  });

  it('by default allows one step per pending effect, and a room that empties keeps its alarm', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    const room = live([stale('a'), stale('b')], [], armed(1));
    const ran: RoomEffect<S>['kind'][] = [];
    const settled = settle(room, machine, (effect) => {
      ran.push(effect.kind);
      return complete(effect);
    });
    expect(ran).toEqual(['close', 'close']);
    expect(settled).toEqual(idle(armed(1)));
  });

  // A failed send swaps itself for a close (#24), so each send may cost two steps.
  it.each([
    {
      name: 'the only send fails and the room empties',
      room: live([open('a')], [to('a', '1')], UNKNOWN),
      expected: ['send', 'close'],
    },
    {
      name: 'every send fails and the room empties',
      room: live([open('a'), open('b')], [to('a', '1'), to('b', '2')], UNKNOWN),
      expected: ['send', 'close', 'send', 'close'],
    },
    {
      // fx was [send, send, setAlarm]: each failure ends the round, so its close runs before
      // the next send, and once every conn is closing no alarm is set
      name: 'every send fails on a room without an alarm',
      room: live([open('a'), open('b')], [to('a', '1'), to('b', '2')], NONE),
      expected: ['send', 'close', 'send', 'close'],
      settled: idle(NONE),
    },
  ])('by default allows two steps per send: $name', ({ room, expected, settled = idle(UNKNOWN) }) => {
    const machine = createRoomMachine<S>(alarmConfig);
    const ran: RoomEffect<S>['kind'][] = [];
    const room1 = settle(room, machine, (effect) => {
      ran.push(effect.kind);
      return failSends(effect);
    });
    expect(ran).toEqual(expected);
    expect(room1).toEqual(settled);
  });

  // A throwing onConnect swaps its greet for a close (#26), like a failed send.
  it.each([
    {
      name: 'onConnect succeeds',
      from: idle(NONE, 100),
      run: complete,
      expected: ['greet', 'setAlarm'],
      settled: live([open('a', 100, 'ua')], [], armed(130), 100),
    },
    {
      // greet + close: exactly the default bound 2 * fx.length (fx = [greet]); the alarm,
      // possibly a subclass's own, is kept
      name: 'onConnect throws on an armed room that then empties',
      from: idle(armed(1), 100),
      run: failGreets,
      expected: ['greet', 'close'],
      settled: idle(armed(1), 100),
    },
    {
      // fx was [greet, setAlarm]; the failure ends the round, and then nobody needs an alarm
      name: 'onConnect throws on a room without an alarm: no alarm is set',
      from: idle(NONE, 100),
      run: failGreets,
      expected: ['greet', 'close'],
      settled: idle(NONE, 100),
    },
  ])('connected on an idle room runs: $name', ({ from, run, expected, settled }) => {
    const machine = createRoomMachine<S>(alarmConfig);
    const start = machine.transition(from, { kind: 'connected', socket: 'a', uid: 'ua' });
    const ran: RoomEffect<S>[] = [];
    const room = settle(start, machine, (effect) => {
      ran.push(effect);
      return run(effect);
    });
    expect(ran.map((effect) => effect.kind)).toEqual(expected);
    expect(room).toEqual(settled);
  });

  // #23: one broadcast closes the stale socket, delivers to the others and arms nothing
  it('lazy: a broadcast closes a stale socket, then delivers to the fresh one, without an alarm', () => {
    const machine = createRoomMachine<S>(lazyConfig);
    const ran: RoomEffect<S>[] = [];
    const start = machine.transition(live([open('a', 0), open('b', 41)], [], NONE, 100), {
      kind: 'published',
      data: 'x',
      target: everyone,
    });
    const settled = settle(start, machine, (effect) => {
      ran.push(effect);
      return complete(effect);
    });
    expect(ran).toEqual([
      { kind: 'close', socket: 'a', code: 1000, reason: 'idle timeout' },
      { kind: 'send', socket: 'b', data: 'x' },
    ]);
    expect(settled).toEqual(live([open('b', 41)], [], NONE, 100));
  });

  it('lazy: a room emptied by the sweep keeps its alarm', () => {
    const machine = createRoomMachine<S>(lazyConfig);
    const start = machine.transition(live([open('a', 0)], [], armed(7), 100), {
      kind: 'published',
      data: 'x',
      target: everyone,
    });
    const ran: RoomEffect<S>['kind'][] = [];
    const settled = settle(start, machine, (effect) => {
      ran.push(effect.kind);
      return complete(effect);
    });
    expect(ran).toEqual(['close']);
    expect(settled).toEqual(idle(armed(7), 100));
  });

  it('a throwing onConnect closes that socket with 1011', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    const ran: RoomEffect<S>[] = [];
    const start = machine.transition(live([open('b')], [], armed(1), 100), {
      kind: 'connected',
      socket: 'a',
      uid: 'ua',
    });
    const settled = settle(start, machine, (effect) => {
      ran.push(effect);
      return failGreets(effect);
    });
    expect(ran).toEqual([
      { kind: 'greet', socket: 'a' },
      { kind: 'close', socket: 'a', code: 1011, reason: 'internal error' },
    ]);
    expect(settled).toEqual(live([open('b')], [], armed(1), 100));
  });

  it('a failed send closes that socket with 1011 and the other deliveries still run', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    const ran: RoomEffect<S>[] = [];
    const room = live([open('a'), open('b')], [to('a', '1'), to('b', '1')], armed(1));
    const settled = settle(room, machine, (effect) => {
      ran.push(effect);
      return effect.kind === 'send' && effect.socket === 'a' ? failSends(effect) : complete(effect);
    });
    expect(ran).toEqual([
      { kind: 'send', socket: 'a', data: '1' },
      { kind: 'close', socket: 'a', code: 1011, reason: 'internal error' },
      { kind: 'send', socket: 'b', data: '1' },
    ]);
    expect(settled).toEqual(live([open('b')], [], armed(1)));
  });
});

// automatic retries: the runtime may run broadcast() again after a dropped connection. With an
// idempotencyKey the second run is a no-op; without one it delivers again (at-least-once).
describe('idempotency of a keyed broadcast', () => {
  const once = (key: string, digest = DX): RoomEvent<S> => ({
    kind: 'publishedOnce',
    data: 'x',
    target: everyone,
    key,
    digest,
  });
  const rooms: { name: string; config?: RoomConfig; room: Room<S> }[] = [
    { name: 'idle, no keys', room: idle(NONE, 100, stored()) },
    { name: 'live, other keys', room: live([open('a'), open('b')], [], armed(1), 100, stored('z')) },
    {
      name: 'live, lazy, a stale conn',
      config: lazyConfig,
      room: live([open('a', 0), open('b')], [], NONE, 100, stored()),
    },
    { name: 'live, a greeting conn', room: live([greeting('a'), open('b')], [], NONE, 100, unsaved('z')) },
  ];

  it.each(rooms)('the same event twice ⇒ the same state and fx: $name', ({ config = alarmConfig, room }) => {
    const { transition, fx } = createRoomMachine<S>(config);
    const first = transition(room, once('k'));
    const second = transition(first, once('k'));
    expect(second).toBe(first);
    expect(fx(second)).toEqual(fx(first));
  });

  it.each(rooms)(
    'a retry after settling delivers nothing and writes nothing: $name',
    ({ config = alarmConfig, room }) => {
      const machine = createRoomMachine<S>(config);
      const settled = settle(machine.transition(room, once('k')), machine, complete);
      const retried = machine.transition(settled, once('k'));
      expect(retried).toBe(settled);
      expect(machine.fx(retried)).toEqual([]);
    },
  );

  // a retry is a new handler: the room is rebuilt from storage, which holds the key
  it('a retry on a rebuilt room (hibernated, or a new instance) delivers nothing', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    const sockets = [{ socket: 'a', open: true, uid: 'ua', connectedAt: 90, autoResponseAt: null }];
    const rebuilt = rebuild<S>({ now: 100, alarm: armed(1), recent: stored('k'), sockets });
    const retried = machine.transition(rebuilt, once('k'));
    expect(retried).toBe(rebuilt);
    expect(machine.fx(retried)).toEqual([]);
  });

  it('a different key is delivered', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    const room = settle(
      machine.transition(live([open('a')], [], armed(1), 100, stored()), once('k')),
      machine,
      complete,
    );
    expect(machine.fx(machine.transition(room, once('j')))).toEqual([
      { kind: 'remember', entries: entries('k', 'j') },
      { kind: 'send', socket: 'a', data: 'x' },
    ]);
  });

  // the reported finding: a key claimed first (by an untrusted caller, say) with other content
  // must not suppress a later broadcast silently. It is refused: reported, nothing delivered,
  // nothing written, so the first claim stays as it was and the caller learns of the conflict.
  it.each(rooms)(
    'the same key with another message after settling is refused, then settles back: $name',
    ({ config = alarmConfig, room }) => {
      const machine = createRoomMachine<S>(config);
      const settled = settle(machine.transition(room, once('k')), machine, complete);
      const conflicting = machine.transition(settled, once('k', DY));
      expect(machine.fx(conflicting)).toEqual([{ kind: 'refuse', key: 'k' }]);
      const ran: RoomEffect<S>[] = [];
      const after = settle(conflicting, machine, (effect) => {
        ran.push(effect);
        return complete(effect);
      });
      expect(ran).toEqual([{ kind: 'refuse', key: 'k' }]);
      expect(after).toEqual(settled);
    },
  );

  it('a retry of the conflicting message is refused again (the first claim is kept)', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    const settled = settle(
      machine.transition(live([open('a')], [], armed(1), 100, stored()), once('k')),
      machine,
      complete,
    );
    const once1 = settle(machine.transition(settled, once('k', DY)), machine, complete);
    expect(machine.fx(machine.transition(once1, once('k', DY)))).toEqual([{ kind: 'refuse', key: 'k' }]);
    expect(machine.transition(once1, once('k'))).toBe(once1);
  });

  it('a legacy plain key (stored before digests) is refused on a rebuilt room', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    const sockets = [{ socket: 'a', open: true, uid: 'ua', connectedAt: 90, autoResponseAt: null }];
    const rebuilt = rebuild<S>({ now: 100, alarm: armed(1), recent: stored(legacy('k')), sockets });
    expect(machine.fx(machine.transition(rebuilt, once('k')))).toEqual([{ kind: 'refuse', key: 'k' }]);
  });

  // negative control: without a key a retried broadcast delivers again
  it('an unkeyed broadcast twice enqueues twice', () => {
    const { transition } = createRoomMachine<S>(alarmConfig);
    const published: RoomEvent<S> = { kind: 'published', data: 'x', target: everyone };
    const twice = transition(transition(live([open('a')], [], armed(1)), published), published);
    expect(twice).toEqual(live([open('a')], [to('a', 'x'), to('a', 'x')], armed(1)));
  });

  it('runs remember first, then the sends, and settles with the key stored', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    const ran: RoomEffect<S>[] = [];
    const settled = settle(
      machine.transition(live([open('a')], [], armed(1), 100, stored('z')), once('k')),
      machine,
      (effect) => {
        ran.push(effect);
        return complete(effect);
      },
    );
    expect(ran).toEqual([
      { kind: 'remember', entries: entries('z', 'k') },
      { kind: 'send', socket: 'a', data: 'x' },
    ]);
    expect(settled).toEqual(live([open('a')], [], armed(1), 100, stored('z', 'k')));
  });

  it('remembers MAX_RECENT_KEYS = 256 keys', () => {
    expect(MAX_RECENT_KEYS).toBe(256);
  });
});

// The entries are put as one ctx.storage value, limited to 128 KiB on a KV-backed object. A
// key is stored at up to 2 bytes per UTF-16 code unit and its digest (64 hex characters) at 1
// byte each; with a generous 32 bytes per entry for the object and its two property names,
// MAX_RECENT_KEYS entries stay within 88 KiB. Longer keys are refused before any I/O.
describe('idempotency key length', () => {
  it('caps a key at 128 UTF-16 code units, which keeps the stored list under 128 KiB', () => {
    expect(MAX_IDEMPOTENCY_KEY_LENGTH).toBe(128);
    expect(MESSAGE_DIGEST_LENGTH).toBe(64);
    const entryBytes = MAX_IDEMPOTENCY_KEY_LENGTH * 2 + MESSAGE_DIGEST_LENGTH + 32;
    expect(MAX_RECENT_KEYS * entryBytes).toBeLessThanOrEqual(88 * 1024);
  });

  it.each([
    { name: 'empty', key: '' },
    { name: 'a UUID', key: '6f1c1b0e-6d4e-4f53-9a0e-3c1f5b7a2d10' },
    { name: '127 units', key: 'a'.repeat(127) },
    { name: '128 units (the limit)', key: 'a'.repeat(128) },
    { name: '128 multi-byte characters', key: '€'.repeat(128) },
    { name: '64 surrogate pairs = 128 units', key: '😀'.repeat(64) },
  ])('accepts a key: $name', ({ key }) => {
    expect(checkIdempotencyKey(key)).toBe(key);
  });

  it.each([
    { name: '129 units', key: 'a'.repeat(129), length: 129 },
    { name: '65 surrogate pairs = 130 units', key: '😀'.repeat(65), length: 130 },
    { name: '20 000 units', key: 'a'.repeat(20_000), length: 20_000 },
  ])('refuses a key: $name', ({ key, length }) => {
    expect(() => checkIdempotencyKey(key)).toThrow(IdempotencyKeyTooLongError);
    expect(() => checkIdempotencyKey(key)).toThrow(TypeError);
    expect(() => checkIdempotencyKey(key)).toThrow(
      `idempotencyKey is ${length} characters long; at most 128 are allowed`,
    );
  });

  it('names the conflict error, which carries the key', () => {
    const error = new IdempotencyKeyConflictError('k');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('IdempotencyKeyConflictError');
    expect(error.key).toBe('k');
    expect(error.message).toBe(
      'idempotencyKey conflict: the key was already used for a different message, which was not delivered',
    );
  });

  // over RPC the error arrives as a plain Error whose message starts with the class name
  it.each<{ name: string; error: unknown; expected: boolean }>([
    { name: 'the error itself (in the object)', error: new IdempotencyKeyConflictError('k'), expected: true },
    {
      name: 'as it arrives over RPC',
      error: new Error(`IdempotencyKeyConflictError: ${new IdempotencyKeyConflictError('k').message}`),
      expected: true,
    },
    {
      name: 'an Error named after it (should RPC keep the name)',
      error: Object.assign(new Error('x'), { name: 'IdempotencyKeyConflictError' }),
      expected: true,
    },
    { name: 'another Error', error: new Error('boom'), expected: false },
    {
      name: 'the name elsewhere in the message',
      error: new Error('not an IdempotencyKeyConflictError: x'),
      expected: false,
    },
    { name: 'a too-long key', error: new IdempotencyKeyTooLongError(129), expected: false },
    { name: 'a string, not an Error', error: 'IdempotencyKeyConflictError: x', expected: false },
    { name: 'undefined', error: undefined, expected: false },
  ])('isIdempotencyKeyConflict: $name → $expected', ({ error, expected }) => {
    expect(isIdempotencyKeyConflict(error)).toBe(expected);
  });

  it('names the error', () => {
    const error = new IdempotencyKeyTooLongError(129);
    expect(error.name).toBe('IdempotencyKeyTooLongError');
    expect(error.length).toBe(129);
  });
});

// settle runs fx(room) in rounds: it computes fx once, runs the effects in order and folds
// their completion events with transitionAll. That equals running fx(room)[0] one step at a
// time (specs/room.qnt: roundsMatchSteps) because every completion but a failed send or greet
// removes exactly its own effect; those two end the round.
describe('settle in rounds', () => {
  const runs = [
    { name: 'complete', run: complete },
    { name: 'failSends', run: failSends },
    { name: 'failGreets', run: failGreets },
  ];

  it.each<{ event: RoomEvent<S>; expected: boolean }>([
    { event: { kind: 'sent', socket: 'a' }, expected: true },
    { event: { kind: 'greeted', socket: 'a' }, expected: true },
    { event: { kind: 'closeDone', socket: 'a' }, expected: true },
    { event: { kind: 'remembered' }, expected: true },
    { event: { kind: 'refused', key: 'k' }, expected: true },
    { event: { kind: 'alarmSet', at: 1 }, expected: true },
    { event: { kind: 'sendFailed', socket: 'a' }, expected: false },
    { event: { kind: 'greetFailed', socket: 'a' }, expected: false },
    // not completions: an effect never yields them, so settle ends the round to be safe
    { event: { kind: 'connected', socket: 'a', uid: 'ua' }, expected: false },
    { event: { kind: 'published', data: 'x', target: everyone }, expected: false },
    { event: { kind: 'publishedOnce', data: 'x', target: everyone, key: 'k', digest: DX }, expected: false },
    { event: { kind: 'clientMessage', socket: 'a', data: 'x' }, expected: false },
    { event: { kind: 'peerClosed', socket: 'a', code: 1000, reason: '' }, expected: false },
    { event: { kind: 'errored', socket: 'a' }, expected: false },
    { event: { kind: 'alarmFired' }, expected: false },
  ])('removesOnlyItsEffect($event.kind) is $expected', ({ event, expected }) => {
    expect(removesOnlyItsEffect(event)).toBe(expected);
  });

  // the lemma the rounds rely on, along every settle run of the transition table
  it.each(rows)(
    'a completion that removesOnlyItsEffect leaves the rest of fx, after: $name',
    ({ config = alarmConfig, from, event }) => {
      const { transition, fx } = createRoomMachine<S>(config);
      for (const { run } of runs) {
        let room = transition(from, event);
        for (let step = 0; step < 100; step++) {
          const [effect, ...rest] = fx(room);
          if (effect === undefined) break;
          const completion = run(effect);
          room = transition(room, completion);
          if (removesOnlyItsEffect(completion)) expect(fx(room)).toEqual(rest);
        }
        expect(fx(room)).toEqual([]);
      }
    },
  );

  it.each(rows)(
    'transitionAll equals folding transition over a round, after: $name',
    ({ config = alarmConfig, from, event }) => {
      const { transition, transitionAll, fx } = createRoomMachine<S>(config);
      const room = transition(from, event);
      for (const { run } of runs) {
        const events = fx(room).map(run);
        expect(transitionAll(room, events)).toEqual(events.reduce(transition, room));
      }
    },
  );

  it.each<{ name: string; config?: RoomConfig; from: Room<S>; events: RoomEvent<S>[] }>([
    { name: 'no events', from: live([open('a')], [to('a', '1')]), events: [] },
    {
      name: 'sent twice to one socket removes its first two deliveries, in order',
      from: live([open('a'), open('b')], [to('a', '1'), to('b', '1'), to('a', '2'), to('a', '3')]),
      events: [
        { kind: 'sent', socket: 'a' },
        { kind: 'sent', socket: 'a' },
      ],
    },
    {
      name: 'sent out of outbox order',
      from: live([open('a'), open('b')], [to('a', '1'), to('b', '1'), to('a', '2')]),
      events: [
        { kind: 'sent', socket: 'b' },
        { kind: 'sent', socket: 'a' },
      ],
    },
    {
      name: 'sent to a socket without a delivery removes nothing',
      from: live([open('a')], [to('a', '1')]),
      events: [
        { kind: 'sent', socket: 'z' },
        { kind: 'sent', socket: 'a' },
        { kind: 'sent', socket: 'a' },
      ],
    },
    {
      name: 'closeDone of every conn empties the room; later completions keep it idle',
      from: live([stale('a'), stale('b')], [], armed(1)),
      events: [
        { kind: 'closeDone', socket: 'a' },
        { kind: 'closeDone', socket: 'b' },
        { kind: 'closeDone', socket: 'a' },
        { kind: 'sent', socket: 'a' },
        { kind: 'alarmSet', at: 7 },
      ],
    },
    {
      name: 'closeDone drops the deliveries of that socket only',
      from: live([open('a'), closing('b', FAULT), open('c')], [to('a', '1'), to('b', '1'), to('c', '1')]),
      events: [
        { kind: 'closeDone', socket: 'b' },
        { kind: 'closeDone', socket: 'z' },
        { kind: 'sent', socket: 'c' },
      ],
    },
    {
      name: 'idle: sent and closeDone runs are the same room',
      from: idle(armed(1)),
      events: [
        { kind: 'sent', socket: 'a' },
        { kind: 'closeDone', socket: 'a' },
      ],
    },
    {
      name: 'a mixed round: remembered, sends, a failure, the alarm',
      from: live(
        [open('a'), open('b'), open('c')],
        [to('a', '1'), to('b', '1'), to('c', '1')],
        NONE,
        100,
        unsaved('k'),
      ),
      events: [
        { kind: 'remembered' },
        { kind: 'sent', socket: 'a' },
        { kind: 'sendFailed', socket: 'b' },
        { kind: 'sent', socket: 'b' },
        { kind: 'sent', socket: 'c' },
        { kind: 'alarmSet', at: 130 },
      ],
    },
    {
      // runs are only ever joined with the run right before them: the second sent must not
      // be folded before the publish that enqueued the delivery it removes
      name: 'sent runs separated by another event apply in order',
      from: live([open('a')], [to('a', '1')], NONE, 100, unsaved('k')),
      events: [
        { kind: 'remembered' },
        { kind: 'sent', socket: 'a' },
        { kind: 'published', data: '2', target: everyone },
        { kind: 'sent', socket: 'a' },
      ],
    },
    {
      name: 'greeted, then closeDone and sent alternating',
      from: live([greeting('a'), closing('b', FAULT), open('c')], [to('c', '1'), to('c', '2')]),
      events: [
        { kind: 'greeted', socket: 'a' },
        { kind: 'sent', socket: 'c' },
        { kind: 'closeDone', socket: 'b' },
        { kind: 'sent', socket: 'c' },
        { kind: 'closeDone', socket: 'c' },
      ],
    },
  ])('transitionAll equals folding transition: $name', ({ config = alarmConfig, from, events }) => {
    const { transition, transitionAll } = createRoomMachine<S>(config);
    expect(transitionAll(from, events)).toEqual(events.reduce(transition, from));
  });

  it('returns the same room for no events', () => {
    const { transitionAll } = createRoomMachine<S>(alarmConfig);
    const room = live([open('a')], [to('a', '1')]);
    expect(transitionAll(room, [])).toBe(room);
  });

  it('runs a whole round before folding it: every send runs before any completion is applied', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    const room = live([open('a'), open('b')], [to('a', '1'), to('b', '2')], armed(1));
    const seen: Room<S>[] = [];
    const counting = {
      ...machine,
      transitionAll: (r: Room<S>, events: readonly RoomEvent<S>[]) => {
        seen.push(r);
        return machine.transitionAll(r, events);
      },
    };
    expect(settle(room, counting, complete)).toEqual(live([open('a'), open('b')], [], armed(1)));
    expect(seen).toEqual([room]);
  });
});

// Rounds keep settle linear in the room: fx runs a constant number of times, and a round of
// n completions is folded in one pass. Before, settle recomputed fx after every effect and
// copied the outbox on every `sent`: O(n²), seconds for 16 000 sockets.
describe('settle is linear in the room', () => {
  const N = 16_000;
  const conns = (make: (socket: S) => Conn<S>) =>
    Array.from({ length: N }, (_, i) => make(`s${i}`)) as unknown as [Conn<S>, ...Conn<S>[]];
  const timed = <T>(f: () => T): { result: T; ms: number } => {
    const start = performance.now();
    const result = f();
    return { result, ms: performance.now() - start };
  };

  it('computes fx three times for a broadcast to 16 000 sockets (bound, round, settled)', () => {
    const machine = createRoomMachine<S>(alarmConfig);
    let calls = 0;
    const counting = {
      ...machine,
      fx: (room: Room<S>) => {
        calls++;
        return machine.fx(room);
      },
    };
    const room = machine.transition(live(conns(open), [], armed(1)), {
      kind: 'published',
      data: 'x',
      target: everyone,
    });
    settle(room, counting, complete);
    expect(calls).toBe(3);
  });

  it.each<{ name: string; config: RoomConfig; from: Room<S>; event: RoomEvent<S>; settled: Room<S> }>([
    {
      name: 'a broadcast to 16 000 open sockets',
      config: alarmConfig,
      from: live(conns(open), [], armed(1)),
      event: { kind: 'published', data: 'x', target: everyone },
      settled: live(conns(open), [], armed(1)),
    },
    {
      name: 'an alarm that closes 16 000 stale sockets',
      config: alarmConfig,
      from: live(
        conns((socket) => open(socket, 0)),
        [],
        NONE,
        100,
      ),
      event: { kind: 'alarmFired' },
      settled: idle(NONE, 100),
    },
    {
      name: 'a lazy broadcast that sweeps 16 000 stale sockets',
      config: lazyConfig,
      from: live(
        conns((socket) => open(socket, 0)),
        [],
        NONE,
        100,
      ),
      event: { kind: 'published', data: 'x', target: everyone },
      settled: idle(NONE, 100),
    },
  ])(
    'settles $name in under 500 ms',
    ({ config, from, event, settled }) => {
      const machine = createRoomMachine<S>(config);
      const { result, ms } = timed(() => settle(machine.transition(from, event), machine, complete));
      expect(result).toEqual(settled);
      expect(ms).toBeLessThan(500);
    },
    60_000,
  );
});

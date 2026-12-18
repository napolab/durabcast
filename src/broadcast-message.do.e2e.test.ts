import { SELF, env, listDurableObjectIds, runInDurableObject } from 'cloudflare:test';
import { vi } from 'vitest';
import {
  BroadcastMessage,
  type BroadcastMessageOptions,
  IdempotencyKeyConflictError,
  IdempotencyKeyTooLongError,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  RECENT_KEYS_STORAGE_KEY,
  RoomDidNotSettleError,
  type WebSocketAttachment,
  isIdempotencyKeyConflict,
} from './broadcast-message.do';
import type { InternalBroadcastMessage } from './broadcast-message.do/internal';
import { messageDigest } from './broadcast-message.do/message-digest';
import { type RoomEffect, type RoomEvent, closeFrame } from './broadcast-message.do/room-machine';
import { createWorker } from './index';

describe('BroadcastMessage Durable Object', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.resetAllMocks();
  });

  describe('Initialization', () => {
    it('initializes and starts correctly', async () => {
      const id = env.BROADCAST_MESSAGE.newUniqueId();
      const stub = env.BROADCAST_MESSAGE.get(id);

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        expect(instance).toBeInstanceOf(BroadcastMessage);
        expect(state.getWebSocketAutoResponse()).toEqual(instance.REQUEST_RESPONSE_PAIR);
        expect(state.getWebSockets().length).toBe(0);
      });
    });
  });

  describe('Room Creation', () => {
    it('creates a room', async () => {
      const date = new Date();
      vi.setSystemTime(date);

      const id = env.BROADCAST_MESSAGE.newUniqueId();
      const stub = env.BROADCAST_MESSAGE.get(id);

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        const roomId = 'room1';
        const uid = 'user1';

        const ws = await instance.createRoom(roomId, uid);
        expect(ws).toBeInstanceOf(WebSocket);

        const alarm = await state.storage.getAlarm();
        expect(alarm).toBe(date.getTime() + instance.INTERVAL);
        expect(state.getWebSockets().length).toBe(1);
      });
    });

    it('creates a webSocket from a request', async () => {
      const date = new Date();
      vi.setSystemTime(date);

      const id = env.BROADCAST_MESSAGE.newUniqueId();
      const stub = env.BROADCAST_MESSAGE.get(id);

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        const roomId = 'room1';
        const uid = 'user1';

        const request = new Request(`http://localhost/rooms/${roomId}?uid=${uid}`, {
          headers: { Upgrade: 'websocket' },
        });
        const res = await instance.fetch(request);

        expect(res.webSocket).toBeInstanceOf(WebSocket);
        const alarm = await state.storage.getAlarm();
        expect(alarm).toBe(date.getTime() + instance.INTERVAL);
        expect(state.getWebSockets().length).toBe(1);
      });
    });
  });

  describe('AUTO_CLOSE Handling', () => {
    it('sets alarm when AUTO_CLOSE is true', async () => {
      const date = new Date();
      vi.setSystemTime(date);

      const id = env.BROADCAST_MESSAGE.newUniqueId();
      const stub = env.BROADCAST_MESSAGE.get(id);

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        vi.spyOn(state.storage, 'setAlarm');
        instance.options.autoClose = true;

        const roomId = 'room1';
        const uid = 'user1';
        await instance.createRoom(roomId, uid);

        expect(state.storage.setAlarm).toHaveBeenCalled();
        expect(state.storage.setAlarm).toHaveBeenCalledWith(date.getTime() + instance.INTERVAL);
      });
    });

    it('does not set alarm when AUTO_CLOSE is false', async () => {
      const date = new Date();
      vi.setSystemTime(date);

      const id = env.BROADCAST_MESSAGE.newUniqueId();
      const stub = env.BROADCAST_MESSAGE.get(id);

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        vi.spyOn(state.storage, 'setAlarm');
        instance.options.autoClose = false;

        const roomId = 'room1';
        const uid = 'user1';
        await instance.createRoom(roomId, uid);

        expect(state.storage.setAlarm).not.toHaveBeenCalled();
      });
    });
  });

  describe('WebSocket State Serialization', () => {
    it('serializes WebSocket state correctly', async () => {
      const id = env.BROADCAST_MESSAGE.newUniqueId();
      const stub = env.BROADCAST_MESSAGE.get(id);
      const date = new Date();
      vi.setSystemTime(date);

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        const roomId = 'room1';
        const uid = 'user1';
        await instance.createRoom(roomId, uid);
        const ws = state.getWebSockets().at(0)!;

        const attachment = ws.deserializeAttachment();
        expect(attachment).toEqual({
          roomId,
          uid,
          connectedAt: date,
        });
      });
    });
  });

  describe('Broadcast Messages', () => {
    it.each([
      { excludes: true, uid: [], message: 'test message', calledTimes: 0 },
      { excludes: false, uid: ['user2'], message: 'test message', calledTimes: 0 },
      { excludes: false, uid: ['user1'], message: 'test message', calledTimes: 1 },
      { excludes: false, uid: [], message: 'test message', calledTimes: 1 },
    ])('broadcasts messages correctly', async ({ excludes, uid, message, calledTimes }) => {
      const id = env.BROADCAST_MESSAGE.newUniqueId();
      const stub = env.BROADCAST_MESSAGE.get(id);

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        await instance.createRoom('room1', 'user1');
        const server = state.getWebSockets().at(0)!;
        vi.spyOn(server, 'send');

        if (excludes) {
          instance.broadcast(message, { excludes: [server] });
        } else {
          instance.broadcast(message, { uid });
        }
        expect(server.send).toHaveBeenCalledTimes(calledTimes);
      });
    });
  });

  describe('WebSocket Aliveness Check', () => {
    it.each([
      { description: 'checks if a WebSocket is alive', offset: () => 0, expected: true },
      { description: 'detects expired WebSocket', offset: (timeout: number) => timeout + 1, expected: false },
    ])('$description', async ({ offset, expected }) => {
      const date = new Date();
      vi.setSystemTime(date);

      const id = env.BROADCAST_MESSAGE.newUniqueId();
      const stub = env.BROADCAST_MESSAGE.get(id);

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        await instance.createRoom('room1', 'user1');
        const ws = state.getWebSockets().at(0)!;

        const offsetTime = offset(instance.TIMEOUT);
        vi.setSystemTime(new Date(date.getTime() + offsetTime));

        expect(instance.isAliveSocket(ws)).toBe(expected);
      });
    });

    it.each([
      { description: 'checks WebSocket aliveness with ping', offset: () => 0, expected: true },
      {
        description: 'detects expired WebSocket with ping',
        offset: (timeout: number) => -timeout - 1,
        expected: false,
      },
    ])('$description', async ({ offset, expected }) => {
      const date = new Date();
      vi.setSystemTime(date);

      const id = env.BROADCAST_MESSAGE.newUniqueId();
      const stub = env.BROADCAST_MESSAGE.get(id);

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        await instance.createRoom('room1', 'user1');
        const ws = state.getWebSockets().at(0)!;

        const offsetTime = offset(instance.TIMEOUT);
        vi.spyOn(state, 'getWebSocketAutoResponseTimestamp').mockReturnValue(new Date(date.getTime() + offsetTime));

        expect(instance.isAliveSocket(ws)).toBe(expected);
      });
    });
  });

  // #22: a client frame is a clientMessage event of the room, not a this.broadcast() call
  describe('WebSocket Message Handling', () => {
    it.each([
      { clientMessages: undefined, delivered: 1 },
      { clientMessages: 'relay', delivered: 1 },
      { clientMessages: 'ignore', delivered: 0 },
    ] as const)(
      'clientMessages: $clientMessages → each socket receives $delivered',
      async ({ clientMessages, delivered }) => {
        const id = env.BROADCAST_MESSAGE.newUniqueId();
        const stub = env.BROADCAST_MESSAGE.get(id);

        await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
          // undefined: a subclass `options` without the key (the README pattern) falls back to 'relay'
          if (clientMessages === undefined) instance.options.clientMessages = undefined;
          else instance.options.clientMessages = clientMessages;
          await instance.createRoom('room1', 'user1');
          await instance.createRoom('room1', 'user2');
          const byUid = (uid: string) => state.getWebSockets().find((ws) => ws.deserializeAttachment().uid === uid)!;
          const sender = byUid('user1');
          const other = byUid('user2');
          vi.spyOn(sender, 'send');
          vi.spyOn(other, 'send');
          vi.spyOn(instance, 'broadcast');

          await instance.webSocketMessage?.(sender, 'message');

          // relayed to every open socket, the sender included (as before #22)
          expect(sender.send).toHaveBeenCalledTimes(delivered);
          expect(other.send).toHaveBeenCalledTimes(delivered);
          if (delivered > 0) {
            expect(sender.send).toHaveBeenCalledWith('message');
            expect(other.send).toHaveBeenCalledWith('message');
          }
          expect(instance.broadcast).not.toHaveBeenCalled();
        });
      },
    );

    it('in ignore mode, broadcast() from the server still reaches every socket', async () => {
      const id = env.BROADCAST_MESSAGE.newUniqueId();
      const stub = env.BROADCAST_MESSAGE.get(id);

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        instance.options.clientMessages = 'ignore';
        await instance.createRoom('room1', 'user1');
        const [server] = state.getWebSockets();
        vi.spyOn(server, 'send');

        await instance.webSocketMessage?.(server, 'from client');
        instance.broadcast('from server');

        expect(server.send).toHaveBeenCalledTimes(1);
        expect(server.send).toHaveBeenCalledWith('from server');
      });
    });

    it('in ignore mode, a client frame over a real socket reaches no other client', async () => {
      const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());
      await runInDurableObject(stub, async (instance: InternalBroadcastMessage) => {
        instance.options.clientMessages = 'ignore';
      });
      const connect = async (uid: string) => {
        const res = await stub.fetch(`http://localhost/rooms/room1?uid=${uid}`, { headers: { Upgrade: 'websocket' } });
        const client = res.webSocket;
        if (client === null) throw new Error('no websocket');
        client.accept();
        return client;
      };
      const speaker = await connect('user1');
      const listener = await connect('user2');
      const received: [string, unknown][] = [];
      speaker.addEventListener('message', (event) => received.push(['user1', event.data]));
      listener.addEventListener('message', (event) => received.push(['user2', event.data]));

      speaker.send('from client');
      await runInDurableObject(stub, async (instance: InternalBroadcastMessage) => {
        instance.broadcast('from server');
      });
      await vi.waitFor(() => expect(received).toHaveLength(2));
      // a sentinel after the client frame: anything relayed would have arrived before it
      await runInDurableObject(stub, async (instance: InternalBroadcastMessage) => {
        instance.broadcast('sentinel');
      });
      await vi.waitFor(() => expect(received).toHaveLength(4));

      // per socket, in order (the order across sockets is not defined)
      const of = (uid: string) => received.filter(([to]) => to === uid).map(([, data]) => data);
      expect(of('user1')).toEqual(['from server', 'sentinel']);
      expect(of('user2')).toEqual(['from server', 'sentinel']);
    });
  });

  describe('Alarm Handling', () => {
    it('resets alarm correctly', async () => {
      const id = env.BROADCAST_MESSAGE.newUniqueId();
      const stub = env.BROADCAST_MESSAGE.get(id);

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        vi.spyOn(state.storage, 'setAlarm');

        await instance.createRoom('room1', 'user1');
        await instance.alarm?.();
        expect(state.storage.setAlarm).toHaveBeenCalled();
        expect(state.storage.setAlarm).toHaveBeenCalledWith(Date.now() + instance.INTERVAL);
      });
    });
  });

  describe('Durable Object IDs', () => {
    it('lists durable object IDs', async () => {
      const id = env.BROADCAST_MESSAGE.newUniqueId();
      // @cloudflare/vitest-plugin no longer isolates storage per test, so the
      // objects created by earlier tests are still listed: assert the delta.
      const before = await listDurableObjectIds(env.BROADCAST_MESSAGE);
      expect(before.some((existing) => existing.equals(id))).toBe(false);

      const stub = env.BROADCAST_MESSAGE.get(id);
      const req = new Request('http://localhost/rooms/room1?uid=user1', {
        headers: {
          Upgrade: 'websocket',
        },
      });
      await stub.fetch(req);

      const after = await listDurableObjectIds(env.BROADCAST_MESSAGE);
      expect(after.length).toBe(before.length + 1);
      expect(after.some((existing) => existing.equals(id))).toBe(true);
    });
  });
});

describe('BroadcastMessage Durable Object with Options', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.resetAllMocks();
  });

  const createStubWithOptions = async (options: BroadcastMessageOptions) => {
    const id = env.BROADCAST_MESSAGE.newUniqueId();
    const stub = env.BROADCAST_MESSAGE.get(id);
    await runInDurableObject(stub, async (instance: InternalBroadcastMessage) => {
      Object.assign(instance.options, options);
    });
    return stub;
  };

  describe('autoClose Option', () => {
    it('sets alarm when autoClose is true', async () => {
      const date = new Date();
      vi.setSystemTime(date);

      const stub = await createStubWithOptions({ autoClose: true });

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        vi.spyOn(state.storage, 'setAlarm');

        await instance.createRoom('room1', 'user1');
        expect(state.storage.setAlarm).toHaveBeenCalledWith(date.getTime() + instance.INTERVAL);
      });
    });

    it('does not set alarm when autoClose is false', async () => {
      const date = new Date();
      vi.setSystemTime(date);

      const stub = await createStubWithOptions({ autoClose: false });

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        vi.spyOn(state.storage, 'setAlarm');

        await instance.createRoom('room1', 'user1');
        expect(state.storage.setAlarm).not.toHaveBeenCalled();
      });
    });
  });

  describe('interval Option', () => {
    it('updates interval and sets alarm accordingly', async () => {
      const date = new Date();
      vi.setSystemTime(date);

      const newInterval = 60000;
      const stub = await createStubWithOptions({ interval: newInterval });

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        vi.spyOn(state.storage, 'setAlarm');

        await instance.createRoom('room1', 'user1');
        expect(state.storage.setAlarm).toHaveBeenCalledWith(date.getTime() + newInterval);
      });
    });
  });

  describe('timeout Option', () => {
    it('updates timeout and checks WebSocket aliveness accordingly', async () => {
      const date = new Date();
      vi.setSystemTime(date);

      const newTimeout = 120000;
      const stub = await createStubWithOptions({ timeout: newTimeout });

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        await instance.createRoom('room1', 'user1');
        const ws = state.getWebSockets().at(0)!;

        const offsetTime = newTimeout + 1;
        vi.setSystemTime(new Date(date.getTime() + offsetTime));

        expect(instance.isAliveSocket(ws)).toBe(false);
      });
    });
  });

  describe('requestResponsePair Option', () => {
    it('updates requestResponsePair and checks ping-pong messages', async () => {
      const date = new Date();
      vi.setSystemTime(date);

      const newRequestResponsePair = { request: 'hello', response: 'world' };
      const stub = await createStubWithOptions({ requestResponsePair: newRequestResponsePair });

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage) => {
        expect(instance.REQUEST_RESPONSE_PAIR.request).toBe('hello');
        expect(instance.REQUEST_RESPONSE_PAIR.response).toBe('world');
      });
    });
  });

  describe('Combination of Options', () => {
    it('handles a combination of options correctly', async () => {
      const date = new Date();
      vi.setSystemTime(date);

      const options: BroadcastMessageOptions = {
        autoClose: true,
        interval: 45000,
        timeout: 90000,
        requestResponsePair: { request: 'ping', response: 'pong' },
      };
      const stub = await createStubWithOptions(options);

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        vi.spyOn(state.storage, 'setAlarm');

        await instance.createRoom('room1', 'user1');
        expect(state.storage.setAlarm).toHaveBeenCalledWith(date.getTime() + options.interval!);

        const ws = state.getWebSockets().at(0)!;
        const offsetTime = options.timeout! + 1;
        vi.setSystemTime(new Date(date.getTime() + offsetTime));
        expect(instance.isAliveSocket(ws)).toBe(false);

        expect(instance.REQUEST_RESPONSE_PAIR.request).toBe('ping');
        expect(instance.REQUEST_RESPONSE_PAIR.response).toBe('pong');
      });
    });
  });
});

// #25: the room is rebuilt from ctx.getWebSockets() on every event, nothing is mirrored.
describe('BroadcastMessage room state is rebuilt per event (#25)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const connect = async (stub: DurableObjectStub, uid: string) => {
    const res = await stub.fetch(`http://localhost/rooms/room1?uid=${uid}`, { headers: { Upgrade: 'websocket' } });
    const client = res.webSocket;
    if (client === null) throw new Error('no websocket');
    client.accept();
    return client;
  };

  it('a fresh instance over the same state reaches the existing sockets', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'user1');
      const [server] = state.getWebSockets();
      vi.spyOn(server, 'send');

      const fresh = new BroadcastMessage(state, env) as unknown as InternalBroadcastMessage;
      fresh.broadcast('hello');

      expect(server.send).toHaveBeenCalledWith('hello');
    });
  });

  it('auto-closes a stale socket that was accepted outside createRoom', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      const pair = new WebSocketPair();
      const server = pair[1];
      state.acceptWebSocket(server);
      server.serializeAttachment({
        roomId: 'room1',
        uid: 'user1',
        connectedAt: new Date(Date.now() - instance.TIMEOUT),
      });
      vi.spyOn(server, 'close');

      await instance.alarm();

      expect(server.close).toHaveBeenCalledWith(1000, 'idle timeout');
    });
  });

  it('pins the readyState assumption behind rebuild', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());
    const seen: { readyState: number; listed: boolean }[] = [];

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage & DurableObject, state) => {
      const original = instance.webSocketClose?.bind(instance);
      instance.webSocketClose = (ws, code, reason, wasClean) => {
        seen.push({ readyState: ws.readyState, listed: state.getWebSockets().includes(ws) });
        return original?.(ws, code, reason, wasClean);
      };
    });

    // a peer close: webSocketClose sees a CLOSING socket that getWebSockets() no longer lists
    const client = await connect(stub, 'user1');
    client.close(1000, 'bye');
    await vi.waitFor(() => expect(seen).toEqual([{ readyState: WebSocket.CLOSING, listed: false }]));

    // a server close: the socket stays listed, CLOSING, so rebuild must filter on readyState
    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'user2');
      await instance.createRoom('room1', 'user3');
      const byUid = (uid: string) => state.getWebSockets().find((ws) => ws.deserializeAttachment().uid === uid);
      const closed = byUid('user2')!;
      const live = byUid('user3')!;
      closed.close(1000, 'done');
      expect(byUid('user2')?.readyState).toBe(WebSocket.CLOSING);
      expect(live.readyState).toBe(WebSocket.OPEN);

      vi.spyOn(live, 'send');
      expect(() => instance.broadcast('after close')).not.toThrow();
      expect(live.send).toHaveBeenCalledWith('after close');
    });
  });

  // As on main, the room never deletes the alarm: it may be a subclass's own. The next alarm()
  // finds the room empty and does not re-arm, so an empty room wakes at most once.
  it('keeps the alarm when the last socket is closed by its peer, and alarm() then does not re-arm', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());
    const client = await connect(stub, 'user1');
    const armed = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(armed).not.toBeNull();

    client.close(1000, 'bye');

    await vi.waitFor(async () => {
      const count = await runInDurableObject(stub, (_instance, state) => state.getWebSockets().length);
      expect(count).toBe(0);
    });
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBe(armed);

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await state.storage.deleteAlarm(); // what the runtime does before it calls alarm()
      await instance.alarm();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("a broadcast to an empty room leaves a subclass's alarm alone", async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      const at = Date.now() + 3_600_000;
      await state.storage.setAlarm(at);
      vi.spyOn(state.storage, 'deleteAlarm');
      vi.spyOn(state.storage, 'setAlarm');

      instance.broadcast('nobody');

      expect(state.storage.deleteAlarm).not.toHaveBeenCalled();
      expect(state.storage.setAlarm).not.toHaveBeenCalled();
      expect(await state.storage.getAlarm()).toBe(at);
    });
  });

  it('keeps the alarm while another socket is still open', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());
    const first = await connect(stub, 'user1');
    await connect(stub, 'user2');
    const armed = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());

    first.close(1000, 'bye');

    await vi.waitFor(async () => {
      const count = await runInDurableObject(stub, (_instance, state) => state.getWebSockets().length);
      expect(count).toBe(1);
    });
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).toBe(armed);
  });

  it('alarm() closes every stale socket and does not re-arm', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'user1');
      await instance.createRoom('room1', 'user2');
      const sockets = state.getWebSockets();
      for (const ws of sockets) vi.spyOn(ws, 'close');
      vi.spyOn(state.storage, 'setAlarm');
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + instance.TIMEOUT);

      await instance.alarm();

      for (const ws of sockets) {
        expect(ws.close).toHaveBeenCalledWith(1000, 'idle timeout');
        expect(ws.readyState).toBe(WebSocket.CLOSING);
      }
      expect(state.storage.setAlarm).not.toHaveBeenCalled();
    });
  });

  it('alarm() closes only the stale socket and re-arms for the others', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      vi.useFakeTimers();
      const now = Date.now();
      await instance.createRoom('room1', 'user1');
      vi.setSystemTime(now + instance.TIMEOUT);
      await instance.createRoom('room1', 'user2');
      const byUid = (uid: string) => state.getWebSockets().find((ws) => ws.deserializeAttachment().uid === uid)!;
      const old = byUid('user1');
      const fresh = byUid('user2');
      vi.spyOn(old, 'close');
      vi.spyOn(fresh, 'close');
      vi.spyOn(state.storage, 'setAlarm');

      await instance.alarm();

      expect(old.close).toHaveBeenCalledWith(1000, 'idle timeout');
      expect(fresh.close).not.toHaveBeenCalled();
      expect(state.storage.setAlarm).toHaveBeenCalledWith(now + instance.TIMEOUT + instance.INTERVAL);
    });
  });

  it('keeps the deprecated sessions getter in sync with getWebSockets()', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage & { sessions: Set<WebSocket> }, state) => {
      await instance.createRoom('room1', 'user1');
      const pair = new WebSocketPair();
      state.acceptWebSocket(pair[1]);

      expect(instance.sessions).toEqual(new Set(state.getWebSockets()));
      expect(instance.sessions.size).toBe(2);

      // a socket the server closed stays listed (CLOSING) until the peer acks, but is no session
      pair[1].close(1000, 'done');
      expect(state.getWebSockets()).toContain(pair[1]);
      expect(instance.sessions.size).toBe(1);
      expect(instance.sessions.has(pair[1])).toBe(false);
    });
  });
});

// #24: a failing socket never stops the room; close / error are answered with a close frame.
describe('BroadcastMessage socket failures (#24)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const connect = async (stub: DurableObjectStub, uid: string) => {
    const res = await stub.fetch(`http://localhost/rooms/room1?uid=${uid}`, { headers: { Upgrade: 'websocket' } });
    const client = res.webSocket;
    if (client === null) throw new Error('no websocket');
    client.accept();
    return client;
  };
  const closeEventOf = (client: WebSocket) =>
    new Promise<{ code: number; reason: string }>((resolve) => {
      client.addEventListener('close', (event) => resolve({ code: event.code, reason: event.reason }));
    });

  it('a send that throws closes that socket with 1011 and the others still receive', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'user1');
      await instance.createRoom('room1', 'user2');
      const byUid = (uid: string) => state.getWebSockets().find((ws) => ws.deserializeAttachment().uid === uid)!;
      const broken = byUid('user1');
      const healthy = byUid('user2');
      vi.spyOn(broken, 'send').mockImplementation(() => {
        throw new Error('send failed');
      });
      vi.spyOn(broken, 'close');
      vi.spyOn(healthy, 'send');
      vi.spyOn(healthy, 'close');

      expect(() => instance.broadcast('hello')).not.toThrow();

      expect(broken.close).toHaveBeenCalledWith(1011, 'internal error');
      expect(healthy.send).toHaveBeenCalledWith('hello');
      expect(healthy.close).not.toHaveBeenCalled();
    });
  });

  it('a throwing send on the only socket closes it and empties the room without throwing', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'user1');
      const [server] = state.getWebSockets();
      vi.spyOn(server, 'send').mockImplementation(() => {
        throw new Error('send failed');
      });
      vi.spyOn(server, 'close');
      vi.spyOn(state.storage, 'deleteAlarm');

      expect(() => instance.broadcast('a')).not.toThrow();
      expect(() => instance.broadcast('b')).not.toThrow();

      expect(server.close).toHaveBeenCalledTimes(1);
      expect(server.close).toHaveBeenCalledWith(1011, 'internal error');
      expect(state.storage.deleteAlarm).not.toHaveBeenCalled();
    });
  });

  it('webSocketError closes the socket with 1011', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'user1');
      const [server] = state.getWebSockets();
      vi.spyOn(server, 'close');

      instance.webSocketError(server, new Error('boom'));

      expect(server.close).toHaveBeenCalledWith(1011, 'internal error');
      expect(server.readyState).toBe(WebSocket.CLOSING);
    });
  });

  it('replies to a peer close with its code and reason', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());
    const client = await connect(stub, 'user1');
    const closed = closeEventOf(client);

    client.close(4001, 'bye');

    expect(await closed).toEqual({ code: 4001, reason: 'bye' });
  });

  it('replies 1000 to a peer close without a status code (1005)', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());
    const client = await connect(stub, 'user1');
    const closed = closeEventOf(client);

    client.close();

    expect((await closed).code).toBe(1000);
  });

  it('webSocketClose replies with ws.close and swallows a throwing close', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'user1');
      const [server] = state.getWebSockets();
      vi.spyOn(server, 'close').mockImplementation(() => {
        throw new Error('already closed');
      });

      expect(() => instance.webSocketClose(server, 1006, '', false)).not.toThrow();
      expect(server.close).toHaveBeenCalledWith(1000, '');
    });
  });

  // Pins which codes ws.close() accepts in workerd: closeFrame must map every peer code onto one.
  describe('close codes accepted by workerd', () => {
    const closeWith = (code: number) => {
      const pair = new WebSocketPair();
      pair[1].accept();
      return () => pair[1].close(code, 'reason');
    };

    it.each([1000, 1001, 1003, 1007, 1011, 1014, 1016, 3000, 4999])('accepts %i', (code) => {
      expect(closeWith(code)).not.toThrow();
    });

    it.each([0, 999, 1004, 1005, 1006, 1015, 5000])('rejects %i', (code) => {
      expect(closeWith(code)).toThrow('Invalid WebSocket close code');
    });

    it.each([0, 999, 1000, 1004, 1005, 1006, 1011, 1015, 4999, 5000, 65535])(
      'closeFrame maps peer code %i onto an accepted code',
      (code) => {
        expect(closeWith(closeFrame({ kind: 'peer', code, reason: '' }).code)).not.toThrow();
      },
    );
  });
});

describe('BroadcastMessage optional uid and onConnect (#26)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const connect = async (stub: DurableObjectStub, query = '?uid=user1') => {
    const res = await stub.fetch(`http://localhost/rooms/room1${query}`, { headers: { Upgrade: 'websocket' } });
    const client = res.webSocket;
    if (client === null) throw new Error('no websocket');
    client.accept();
    return client;
  };
  const closeEventOf = (client: WebSocket) =>
    new Promise<{ code: number; reason: string }>((resolve) => {
      client.addEventListener('close', (event) => resolve({ code: event.code, reason: event.reason }));
    });
  const messagesOf = (client: WebSocket) => {
    const received: unknown[] = [];
    client.addEventListener('message', (event) => received.push(event.data));
    return received;
  };
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it('createRoom without a uid stores a generated one in the attachment', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1');
      await instance.createRoom('room1');
      const [a, b] = state.getWebSockets().map((ws) => (ws.deserializeAttachment() as WebSocketAttachment).uid);

      expect(a).toMatch(uuid);
      expect(b).toMatch(uuid);
      expect(a).not.toBe(b);
    });
  });

  it('a request without a uid through the Worker gets 101 and a generated uid', async () => {
    const res = await SELF.fetch('http://localhost/rooms/anonymous-room', { headers: { Upgrade: 'websocket' } });
    expect(res.status).toBe(101);
    res.webSocket?.accept();

    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.idFromName('anonymous-room'));
    await runInDurableObject(stub, async (_instance: InternalBroadcastMessage, state) => {
      const [server] = state.getWebSockets();
      expect((server.deserializeAttachment() as WebSocketAttachment).uid).toMatch(uuid);
    });
  });

  it('calls onConnect once with the accepted socket and its attachment', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      const calls: [WebSocket, WebSocketAttachment][] = [];
      instance.onConnect = (ws, attachment) => {
        calls.push([ws, attachment]);
      };
      await instance.createRoom('room1', 'user1');
      const [server] = state.getWebSockets();

      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toBe(server);
      expect(calls[0][1]).toEqual({ roomId: 'room1', uid: 'user1', connectedAt: expect.any(Date) });
    });
  });

  it('a message onConnect sends reaches the new client first', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());
    await runInDurableObject(stub, async (instance: InternalBroadcastMessage) => {
      instance.onConnect = (ws) => ws.send('{"v":1}');
    });

    const client = await connect(stub);
    const received = messagesOf(client);
    await runInDurableObject(stub, async (instance: InternalBroadcastMessage) => {
      instance.broadcast('after');
    });

    await vi.waitFor(() => expect(received).toEqual(['{"v":1}', 'after']));
  });

  it('a throwing onConnect closes that socket with 1011', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());
    await runInDurableObject(stub, async (instance: InternalBroadcastMessage) => {
      instance.onConnect = () => {
        throw new Error('no greeting');
      };
    });

    const client = await connect(stub);

    expect(await closeEventOf(client)).toEqual({ code: 1011, reason: 'internal error' });
  });

  it('a rejecting onConnect closes that socket with 1011 afterwards', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());
    let reject = (_: unknown) => {};
    await runInDurableObject(stub, async (instance: InternalBroadcastMessage) => {
      instance.onConnect = () =>
        new Promise<void>((_, r) => {
          reject = r;
        });
    });

    const client = await connect(stub);
    const closed = closeEventOf(client);
    const received = messagesOf(client);
    await runInDurableObject(stub, async (instance: InternalBroadcastMessage) => {
      instance.broadcast('while pending');
    });
    await vi.waitFor(() => expect(received).toEqual(['while pending']));

    await runInDurableObject(stub, async () => {
      reject(new Error('late failure'));
    });

    expect(await closed).toEqual({ code: 1011, reason: 'internal error' });
  });

  it('onConnect is not awaited: createRoom resolves while its promise is pending', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      instance.onConnect = () => new Promise<void>(() => {});
      const now = Date.now();

      const ws = await instance.createRoom('room1', 'user1');

      expect(ws).toBeInstanceOf(WebSocket);
      expect(state.getWebSockets()).toHaveLength(1);
      expect(await state.storage.getAlarm()).toBeGreaterThanOrEqual(now + instance.INTERVAL);
    });
  });

  it('onConnect may call this.broadcast(): delivered once, and the room still sets its alarm', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'user1');
      const [first] = state.getWebSockets();
      vi.spyOn(first, 'send');
      vi.spyOn(state.storage, 'setAlarm');
      await state.storage.deleteAlarm();
      let second: WebSocket | undefined;
      instance.onConnect = (ws, attachment) => {
        second = ws;
        vi.spyOn(ws, 'send');
        instance.broadcast(`joined ${attachment.uid}`);
      };

      await instance.createRoom('room1', 'user2');
      if (second === undefined) throw new Error('onConnect was not called');

      expect(first.send).toHaveBeenCalledTimes(1);
      expect(first.send).toHaveBeenCalledWith('joined user2');
      // the nested broadcast treats the new socket as open already
      expect(second.send).toHaveBeenCalledTimes(1);
      expect(second.send).toHaveBeenCalledWith('joined user2');
      expect(second.readyState).toBe(WebSocket.OPEN);
      expect(state.storage.setAlarm).toHaveBeenCalledTimes(1);
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });
});

// #23: autoCloseStrategy 'lazy' never sets an alarm; stale sockets are closed on the next event.
describe('BroadcastMessage autoCloseStrategy (#23)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const lazyStub = async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());
    await runInDurableObject(stub, (instance: InternalBroadcastMessage) => {
      instance.options.autoCloseStrategy = 'lazy';
    });
    return stub;
  };
  // A socket accepted outside createRoom whose last sign of life is `TIMEOUT` ms ago: stale.
  const acceptStale = (instance: InternalBroadcastMessage, state: DurableObjectState, uid: string) => {
    const server = new WebSocketPair()[1];
    state.acceptWebSocket(server);
    server.serializeAttachment({
      roomId: 'room1',
      uid,
      connectedAt: new Date(Date.now() - instance.TIMEOUT),
    } satisfies WebSocketAttachment);
    vi.spyOn(server, 'send');
    vi.spyOn(server, 'close');
    return server;
  };
  const connect = async (stub: DurableObjectStub, uid: string) => {
    const res = await stub.fetch(`http://localhost/rooms/room1?uid=${uid}`, { headers: { Upgrade: 'websocket' } });
    const client = res.webSocket;
    if (client === null) throw new Error('no websocket');
    client.accept();
    return client;
  };

  it("defaults to 'alarm', also for a subclass options object without the key", async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      expect(instance.options.autoCloseStrategy).toBe('alarm');
      instance.options.autoCloseStrategy = undefined;
      expect(instance.AUTO_CLOSE_STRATEGY).toBe('alarm');

      await instance.createRoom('room1', 'user1');

      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });

  it('lazy: createRoom sets no alarm', async () => {
    const stub = await lazyStub();

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      vi.spyOn(state.storage, 'setAlarm');

      await instance.createRoom('room1', 'user1');
      await instance.createRoom('room1', 'user2');

      expect(state.storage.setAlarm).not.toHaveBeenCalled();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it('lazy: the next broadcast closes a stale socket with 1000 before delivering, and it receives nothing', async () => {
    const stub = await lazyStub();

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'fresh');
      const fresh = state.getWebSockets()[0];
      vi.spyOn(fresh, 'send');
      const stale = acceptStale(instance, state, 'stale');

      instance.broadcast('hello');

      expect(stale.close).toHaveBeenCalledWith(1000, 'idle timeout');
      expect(stale.send).not.toHaveBeenCalled();
      expect(fresh.send).toHaveBeenCalledWith('hello');
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it('lazy: a stale socket is closed even when the broadcast does not target it', async () => {
    const stub = await lazyStub();

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      const stale = acceptStale(instance, state, 'stale');

      instance.broadcast('hello', { uid: ['nobody'] });

      expect(stale.close).toHaveBeenCalledWith(1000, 'idle timeout');
      expect(stale.send).not.toHaveBeenCalled();
    });
  });

  it('lazy: the next connect closes a stale socket', async () => {
    const stub = await lazyStub();

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      const stale = acceptStale(instance, state, 'stale');

      await instance.createRoom('room1', 'user1');

      expect(stale.close).toHaveBeenCalledWith(1000, 'idle timeout');
      expect(state.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN)).toHaveLength(1);
    });
  });

  it('lazy: the next client frame closes a stale socket, which does not get the relay', async () => {
    const stub = await lazyStub();

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'fresh');
      const fresh = state.getWebSockets()[0];
      vi.spyOn(fresh, 'send');
      const stale = acceptStale(instance, state, 'stale');

      await instance.webSocketMessage?.(fresh, 'hi');

      expect(stale.close).toHaveBeenCalledWith(1000, 'idle timeout');
      expect(stale.send).not.toHaveBeenCalled();
      expect(fresh.send).toHaveBeenCalledWith('hi');
    });
  });

  it('lazy: without an event a stale socket stays open (the trade-off)', async () => {
    const stub = await lazyStub();

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      const stale = acceptStale(instance, state, 'stale');

      expect(instance.isAliveSocket(stale)).toBe(false);
      expect(stale.close).not.toHaveBeenCalled();
      expect(stale.readyState).toBe(WebSocket.OPEN);
    });
  });

  it("lazy: alarm() (a subclass's own alarm) closes nothing and does not re-arm", async () => {
    const stub = await lazyStub();

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      const stale = acceptStale(instance, state, 'stale');
      vi.spyOn(state.storage, 'setAlarm');

      await instance.alarm();

      expect(stale.close).not.toHaveBeenCalled();
      expect(state.storage.setAlarm).not.toHaveBeenCalled();
    });
  });

  it('lazy: an alarm the subclass set survives the last socket closing', async () => {
    const stub = await lazyStub();
    const client = await connect(stub, 'user1');
    const at = Date.now() + 3_600_000;
    await runInDurableObject(stub, (_instance, state) => state.storage.setAlarm(at));

    client.close(1000, 'bye');

    await vi.waitFor(async () => {
      const count = await runInDurableObject(stub, (_instance, state) => state.getWebSockets().length);
      expect(count).toBe(0);
    });
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBe(at);
  });
});

// The settle bound only turns a modelling bug into an error. The driver must not let that error
// escape a handler: a throw out of broadcast() would reject the caller's RPC, and a throw out
// of webSocketMessage / webSocketClose / webSocketError / alarm() would fail the event.
describe('BroadcastMessage driver survives RoomDidNotSettleError', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  type Driven = InternalBroadcastMessage & { run(effect: RoomEffect<WebSocket>): RoomEvent<WebSocket> };
  // A run that completes nothing, so the room can never settle (a stand-in for a modelling bug).
  const neverSettle = (instance: InternalBroadcastMessage) => {
    const run = vi.spyOn(instance as Driven, 'run').mockReturnValue({ kind: 'alarmFired' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    return { run, error };
  };
  const expectLoggedOnce = (error: ReturnType<typeof neverSettle>['error'], bound: number) => {
    const logged = error.mock.calls.filter(([message]) => message === 'durabcast: room did not settle');
    expect(logged).toEqual([['durabcast: room did not settle', new RoomDidNotSettleError(bound)]]);
    expect(logged[0][1]).toBeInstanceOf(RoomDidNotSettleError);
  };

  it.each<{ name: string; handle: (instance: InternalBroadcastMessage, ws: WebSocket) => unknown }>([
    { name: 'broadcast', handle: (instance) => instance.broadcast('x') },
    { name: 'webSocketMessage', handle: (instance, ws) => instance.webSocketMessage?.(ws, 'x') },
    { name: 'webSocketClose', handle: (instance, ws) => instance.webSocketClose(ws, 4000, 'bye', true) },
    { name: 'webSocketError', handle: (instance, ws) => instance.webSocketError(ws, new Error('boom')) },
  ])('$name logs it and does not throw', async ({ handle }) => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'user1');
      const [ws] = state.getWebSockets();
      const { run, error } = neverSettle(instance);

      expect(() => handle(instance, ws)).not.toThrow();

      // one pending effect (send or close) → bound 2
      expect(run).toHaveBeenCalledTimes(2);
      expectLoggedOnce(error, 2);
    });
  });

  it('alarm() logs it and resolves', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage) => {
      await instance.createRoom('room1', 'user1');
      const { error } = neverSettle(instance);

      // alarm() sees no stored alarm: the open socket wants a setAlarm → bound 2
      await expect(instance.alarm()).resolves.toBeUndefined();
      expectLoggedOnce(error, 2);
    });
  });

  it('createRoom logs it and still returns the client socket', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage) => {
      const { error } = neverSettle(instance);

      // greet + setAlarm → bound 4
      await expect(instance.createRoom('room1', 'user1')).resolves.toBeInstanceOf(WebSocket);
      expectLoggedOnce(error, 4);
    });
  });

  it('a broadcast over RPC resolves', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());
    const error = await runInDurableObject(stub, async (instance: InternalBroadcastMessage) => {
      await instance.createRoom('room1', 'user1');
      return neverSettle(instance).error;
    });

    const rpc = stub as unknown as { broadcast(message: string): Promise<void> };
    await expect(rpc.broadcast('x')).resolves.toBeUndefined();

    expectLoggedOnce(error, 2);
  });

  it('rethrows any other error', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage) => {
      await instance.createRoom('room1', 'user1');
      vi.spyOn(instance as Driven, 'run').mockImplementation(() => {
        throw new TypeError('driver bug');
      });

      expect(() => instance.broadcast('x')).toThrow(TypeError);
    });
  });
});

// Type-level pin: broadcast now returns void | Promise<void>, and a void override (the README
// pattern before idempotency keys) still compiles.
class VoidOverrideRoom extends BroadcastMessage {
  broadcast(message: string | ArrayBuffer): void {
    super.broadcast(message);
  }
}
it('a void broadcast override compiles and is its own function (not marked by the base)', () => {
  expect(VoidOverrideRoom.prototype.broadcast).not.toBe(BroadcastMessage.prototype.broadcast);
});

// Automatic retries: the runtime may run a retryable() broadcast again after a dropped
// connection. With an idempotencyKey the room delivers once per key (the recent keys live in
// ctx.storage); without one a retry delivers again (at-least-once).
describe('BroadcastMessage idempotent broadcast (automatic retries)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const connect = async (stub: DurableObjectStub, uid: string) => {
    const res = await stub.fetch(`http://localhost/rooms/room1?uid=${uid}`, { headers: { Upgrade: 'websocket' } });
    const client = res.webSocket;
    if (client === null) throw new Error('no websocket');
    client.accept();
    const received: unknown[] = [];
    client.addEventListener('message', (event) => received.push(event.data));
    return { client, received };
  };
  type Rpc = { broadcast(message: string, options?: { idempotencyKey?: string; uid?: string[] }): Promise<void> };

  it.each([
    { name: 'the same key twice delivers once', keys: ['k', 'k'], sends: 1 },
    { name: 'two keys deliver twice', keys: ['k', 'j'], sends: 2 },
    { name: 'no key delivers twice (at-least-once)', keys: [undefined, undefined], sends: 2 },
  ])('$name', async ({ keys, sends }) => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'user1');
      const [server] = state.getWebSockets();
      vi.spyOn(server, 'send');

      for (const idempotencyKey of keys) await instance.broadcast('hello', { idempotencyKey });

      expect(server.send).toHaveBeenCalledTimes(sends);
    });
  });

  // Separate events (RPC calls, a retry racing its original): the storage read holds the
  // input gate, so each call reads the keys the previous one wrote.
  it('concurrent RPC calls with the same key deliver once', async () => {
    const stub = env.BROADCAST_MESSAGE.getByName(`race-${crypto.randomUUID()}`);
    const { client, received } = await connect(stub, 'user1');
    const rpc = stub as unknown as Rpc;

    await Promise.all([1, 2, 3].map(() => rpc.broadcast('once', { idempotencyKey: 'k' })));
    await rpc.broadcast('done');

    await vi.waitFor(() => expect(received).toEqual(['once', 'done']));
    client.close();
  });

  // The finding's race: separate calls with the same key and different messages. The digest is
  // awaited before the storage read, and the read and the dispatch are one step (input gate),
  // so exactly one is delivered and stored; every other one is refused, none is lost silently.
  it('concurrent RPC calls with the same key and different messages: one delivered, the rest rejected', async () => {
    const stub = env.BROADCAST_MESSAGE.getByName(`race-${crypto.randomUUID()}`);
    const { client, received } = await connect(stub, 'user1');
    const rpc = stub as unknown as Rpc;
    const messages = ['m0', 'm1', 'm2'];

    const results = await Promise.allSettled(
      messages.map((message) => rpc.broadcast(message, { idempotencyKey: 'k' })),
    );
    await rpc.broadcast('done');

    const delivered = messages.filter((_, i) => results[i]?.status === 'fulfilled');
    const rejected = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
    expect(delivered).toHaveLength(1);
    expect(rejected).toHaveLength(2);
    expect(rejected.every(isIdempotencyKeyConflict)).toBe(true);
    await vi.waitFor(() => expect(received).toEqual([...delivered, 'done']));
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.get(RECENT_KEYS_STORAGE_KEY)).toEqual([
        { key: 'k', digest: await messageDigest(delivered[0] ?? '') },
      ]);
    });
    client.close();
  });

  // Inside the object, calls started in the same turn all read the keys before any of them
  // writes, so they are not deduplicated (and different keys can overwrite each other). The
  // README tells in-object callers to await each keyed broadcast. Pinned so that a fix shows.
  it('keyed broadcasts started in the same turn inside the object are not deduplicated', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'user1');
      const [server] = state.getWebSockets();
      vi.spyOn(server, 'send');

      await Promise.all([
        instance.broadcast('hello', { idempotencyKey: 'k' }),
        instance.broadcast('hello', { idempotencyKey: 'k' }),
      ]);

      expect(server.send).toHaveBeenCalledTimes(2);
    });
  });

  it('without a key, broadcast stays synchronous', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'user1');
      const [server] = state.getWebSockets();
      vi.spyOn(server, 'send');

      expect(instance.broadcast('hello')).toBeUndefined();
      expect(server.send).toHaveBeenCalledWith('hello');
    });
  });

  it('stores the recent keys, newest last, under durabcast:recent-idempotency-keys', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.broadcast('a', { idempotencyKey: 'k1' });
      await instance.broadcast('b', { idempotencyKey: 'k2' });
      instance.broadcast('c');

      expect(await state.storage.get(RECENT_KEYS_STORAGE_KEY)).toEqual([
        { key: 'k1', digest: await messageDigest('a') },
        { key: 'k2', digest: await messageDigest('b') },
      ]);
      expect(RECENT_KEYS_STORAGE_KEY).toBe('durabcast:recent-idempotency-keys');
    });
  });

  it('remembers at most 256 keys: the oldest is forgotten', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      for (let i = 0; i <= 256; i++) await instance.broadcast('x', { idempotencyKey: `k${i}` });
      const keys = await state.storage.get<{ key: string }[]>(RECENT_KEYS_STORAGE_KEY);
      expect(keys).toHaveLength(256);
      expect(keys?.[0]?.key).toBe('k1');
      expect(keys?.at(-1)?.key).toBe('k256');

      await instance.createRoom('room1', 'user1');
      const [server] = state.getWebSockets();
      vi.spyOn(server, 'send');
      await instance.broadcast('x', { idempotencyKey: 'k1' });
      expect(server.send).not.toHaveBeenCalled();
      await instance.broadcast('x', { idempotencyKey: 'k0' });
      expect(server.send).toHaveBeenCalledTimes(1);
    });
  });

  // The keys are stored together in one value (128 KiB at most on a KV-backed object, which
  // Miniflare does not enforce), so a key longer than MAX_IDEMPOTENCY_KEY_LENGTH is refused
  // synchronously, before the storage read: nothing is sent and nothing is written.
  // Over RPC a message has no static type. A keyed broadcast refuses anything but a string, an
  // ArrayBuffer or a view synchronously, before the storage read: an array or a plain object
  // would otherwise be digested from a lossy copy.
  it.each([
    { name: 'an array', message: [1, 2] },
    { name: 'a plain object', message: { a: 1 } },
  ])('a keyed broadcast refuses $name with a TypeError, delivering and storing nothing', async ({ message }) => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'user1');
      const [server] = state.getWebSockets();
      vi.spyOn(server, 'send');
      const get = vi.spyOn(state.storage, 'get');

      expect(() =>
        (instance as unknown as BroadcastMessage).broadcast(message as unknown as string, { idempotencyKey: 'k' }),
      ).toThrow(TypeError);

      expect(server.send).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
      expect(await state.storage.get(RECENT_KEYS_STORAGE_KEY)).toBeUndefined();
    });
  });

  it('refuses a key longer than 128 characters before delivering or storing anything', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'user1');
      const [server] = state.getWebSockets();
      vi.spyOn(server, 'send');
      const tooLong = 'k'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1);

      expect(() => instance.broadcast('x', { idempotencyKey: tooLong })).toThrow(IdempotencyKeyTooLongError);
      expect(() => instance.broadcast('x', { idempotencyKey: tooLong })).toThrow(TypeError);
      expect(server.send).not.toHaveBeenCalled();
      expect(await state.storage.get(RECENT_KEYS_STORAGE_KEY)).toBeUndefined();

      const longest = 'k'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH);
      await instance.broadcast('y', { idempotencyKey: longest });
      expect(server.send).toHaveBeenCalledWith('y');
      expect(await state.storage.get(RECENT_KEYS_STORAGE_KEY)).toEqual([
        { key: longest, digest: await messageDigest('y') },
      ]);
    });
  });

  // the worst case of the size bound: 256 keys of 128 non-Latin1 units (2 bytes each) with
  // their digests, about 88 KiB, under the 128 KiB value limit of a KV-backed object (which
  // Miniflare does not enforce: this pins that the put and the read back succeed)
  it('stores a full window of the longest multi-byte keys with their digests', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      const keyOf = (i: number) => `${i}`.padStart(3, '0').concat('€'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH - 3));
      for (let i = 0; i < 256; i++) await instance.broadcast(`m${i}`, { idempotencyKey: keyOf(i) });

      const entries = await state.storage.get<{ key: string; digest: string }[]>(RECENT_KEYS_STORAGE_KEY);
      expect(entries).toHaveLength(256);
      expect(entries?.every((entry) => entry.key.length === 128 && entry.digest.length === 64)).toBe(true);
      expect(entries?.at(-1)).toEqual({ key: keyOf(255), digest: await messageDigest('m255') });
    });
  });

  // The reported finding: a key claimed first (by an untrusted client that chose it, say)
  // with other content must not suppress a later broadcast silently. The later call delivers
  // nothing and rejects with IdempotencyKeyConflictError; the first claim stays as it was.
  describe('the same key with a different message (a conflict)', () => {
    it('rejects, delivers nothing, writes nothing and logs', async () => {
      const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        await instance.createRoom('room1', 'user1');
        const [server] = state.getWebSockets();
        vi.spyOn(server, 'send');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        await instance.broadcast('claimed', { idempotencyKey: 'k' });
        const before = await state.storage.get(RECENT_KEYS_STORAGE_KEY);

        await expect(instance.broadcast('legitimate', { idempotencyKey: 'k' })).rejects.toThrow(
          IdempotencyKeyConflictError,
        );

        expect(server.send).toHaveBeenCalledTimes(1);
        expect(server.send).toHaveBeenCalledWith('claimed');
        expect(await state.storage.get(RECENT_KEYS_STORAGE_KEY)).toEqual(before);
        expect(warn).toHaveBeenCalledWith('durabcast: idempotencyKey conflict, nothing delivered', 'k');
      });
    });

    it('the rejection carries the key; a retry of the first message is still a duplicate', async () => {
      const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        await instance.createRoom('room1', 'user1');
        const [server] = state.getWebSockets();
        vi.spyOn(server, 'send');
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        await instance.broadcast('first', { idempotencyKey: 'k' });

        const error = await Promise.resolve(instance.broadcast('second', { idempotencyKey: 'k' })).catch(
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(IdempotencyKeyConflictError);
        expect((error as IdempotencyKeyConflictError).key).toBe('k');

        await expect(instance.broadcast('first', { idempotencyKey: 'k' })).resolves.toBeUndefined();
        await instance.broadcast('second', { idempotencyKey: 'j' });
        expect(vi.mocked(server.send).mock.calls).toEqual([['first'], ['second']]);
      });
    });

    it('the same bytes as text and as binary are different messages', async () => {
      const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        await instance.broadcast('abc', { idempotencyKey: 'k' });
        const binary = new TextEncoder().encode('abc').buffer;

        await expect(
          (instance as unknown as BroadcastMessage).broadcast(binary, { idempotencyKey: 'k' }),
        ).rejects.toThrow(IdempotencyKeyConflictError);
      });
    });

    // A TypedArray is sent as the bytes it covers: two views with different bytes are
    // different messages even when copying them element by element to 8 bits would agree.
    it('TypedArrays with different bytes are different messages (no 8-bit truncation)', async () => {
      const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
        await instance.createRoom('room1', 'user1');
        const [server] = state.getWebSockets();
        vi.spyOn(server, 'send');
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const send = (message: unknown) =>
          (instance as unknown as BroadcastMessage).broadcast(message as ArrayBuffer, { idempotencyKey: 'k' });

        await send(new Uint16Array([0x100]));
        await expect(send(new Uint16Array([0x200]))).rejects.toThrow(IdempotencyKeyConflictError);
        await expect(send(new Uint16Array([0x100]))).resolves.toBeUndefined();
        expect(server.send).toHaveBeenCalledTimes(1);
      });
    });

    // A view and an ArrayBuffer with the same bytes reach clients as the same binary frame.
    it('a view and an ArrayBuffer with the same bytes are the same message', async () => {
      const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage) => {
        const send = (message: unknown) =>
          (instance as unknown as BroadcastMessage).broadcast(message as ArrayBuffer, { idempotencyKey: 'k' });

        await send(new Uint8Array([9, 1, 2, 3, 9]).subarray(1, 4));
        await expect(send(new Uint8Array([1, 2, 3]).buffer)).resolves.toBeUndefined();
      });
    });

    it('a conflict on an empty room rejects too', async () => {
      const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

      await runInDurableObject(stub, async (instance: InternalBroadcastMessage) => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        await instance.broadcast('a', { idempotencyKey: 'k' });

        await expect(instance.broadcast('b', { idempotencyKey: 'k' })).rejects.toThrow(IdempotencyKeyConflictError);
      });
    });
  });

  // Storage written before digests holds plain keys. Their message is unknown, so a repeat of
  // such a key cannot be shown to be a duplicate: it is a conflict (rejected, nothing
  // delivered), never a silent drop. The plain entries are kept as they are.
  it('a plain key stored by an earlier version is a conflict; new keys are stored next to it', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await state.storage.put(RECENT_KEYS_STORAGE_KEY, ['old1', 'old2']);
      await instance.createRoom('room1', 'user1');
      const [server] = state.getWebSockets();
      vi.spyOn(server, 'send');
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      await expect(instance.broadcast('hello', { idempotencyKey: 'old1' })).rejects.toThrow(
        IdempotencyKeyConflictError,
      );
      expect(server.send).not.toHaveBeenCalled();

      await instance.broadcast('hello', { idempotencyKey: 'new' });
      expect(server.send).toHaveBeenCalledWith('hello');
      expect(await state.storage.get(RECENT_KEYS_STORAGE_KEY)).toEqual([
        'old1',
        'old2',
        { key: 'new', digest: await messageDigest('hello') },
      ]);
    });
  });

  it('a key used on an empty room is still remembered: a retry after a connect delivers nothing', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.broadcast('hello', { idempotencyKey: 'k' });
      await instance.createRoom('room1', 'user1');
      const [server] = state.getWebSockets();
      vi.spyOn(server, 'send');

      await instance.broadcast('hello', { idempotencyKey: 'k' });

      expect(server.send).not.toHaveBeenCalled();
    });
  });

  it('a fresh instance over the same storage (hibernation) remembers the key', async () => {
    const stub = env.BROADCAST_MESSAGE.get(env.BROADCAST_MESSAGE.newUniqueId());

    await runInDurableObject(stub, async (instance: InternalBroadcastMessage, state) => {
      await instance.createRoom('room1', 'user1');
      const [server] = state.getWebSockets();
      vi.spyOn(server, 'send');
      await instance.broadcast('hello', { idempotencyKey: 'k' });

      const fresh = new BroadcastMessage(state, env) as unknown as InternalBroadcastMessage;
      await fresh.broadcast('hello', { idempotencyKey: 'k' });

      expect(server.send).toHaveBeenCalledTimes(1);
    });
  });

  it('over RPC from getByName with retry options, a repeated key reaches the client once', async () => {
    const name = `retry-${crypto.randomUUID()}`;
    const stub = env.BROADCAST_MESSAGE.getByName(name, { retry: { maxRetries: 2, timeoutMs: 1_000 } });
    const { client, received } = await connect(stub, 'user1');
    const rpc = stub as unknown as Rpc;

    await rpc.broadcast('once', { idempotencyKey: 'k' });
    await rpc.broadcast('once', { idempotencyKey: 'k' });
    await rpc.broadcast('again');
    await rpc.broadcast('again');

    await vi.waitFor(() => expect(received).toHaveLength(3));
    expect(received).toEqual(['once', 'again', 'again']);
    client.close();
  });

  const listen = async (roomId: string) => {
    const res = await SELF.fetch(`http://localhost/rooms/${roomId}?uid=user1`, { headers: { Upgrade: 'websocket' } });
    const client = res.webSocket;
    if (client === null) throw new Error('no websocket');
    client.accept();
    const received: unknown[] = [];
    client.addEventListener('message', (event) => received.push(event.data));
    return { client, received };
  };
  const postTo =
    (fetcher: (url: string, init: RequestInit) => Response | Promise<Response>, roomId: string) =>
    (message: string, headers: Record<string, string> = {}) =>
      fetcher(`http://localhost/rooms/${roomId}/broadcast`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ message }),
      });

  // The reported finding: the example passed the client's Idempotency-Key header as the key,
  // so one client could claim a key and suppress another's broadcast. The example has no
  // authentication, so it has no principal to scope a client's id to, and ignores the header:
  // every request gets its own key (a runtime retry of the call still reuses it).
  it('the example Worker never uses a client-supplied Idempotency-Key as the key', async () => {
    const roomId = `worker-${crypto.randomUUID()}`;
    const { client, received } = await listen(roomId);
    const post = postTo((url, init) => SELF.fetch(url, init), roomId);

    expect((await post('claimed', { 'Idempotency-Key': 'k' })).status).toBe(200);
    expect((await post('legitimate', { 'Idempotency-Key': 'k' })).status).toBe(200);
    expect((await post('legitimate', { 'Idempotency-Key': 'k' })).status).toBe(200);

    await vi.waitFor(() => expect(received).toEqual(['claimed', 'legitimate', 'legitimate']));
    client.close();
  });

  it('the example Worker answers 400 to an Idempotency-Key longer than 128 characters', async () => {
    const roomId = `worker-${crypto.randomUUID()}`;
    const { client, received } = await listen(roomId);
    const post = postTo((url, init) => SELF.fetch(url, init), roomId);

    const refused = await post('long', { 'Idempotency-Key': 'k'.repeat(129) });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toBe('Idempotency-Key must be at most 128 characters');
    expect((await post('longest', { 'Idempotency-Key': 'k'.repeat(128) })).status).toBe(200);

    await vi.waitFor(() => expect(received).toEqual(['longest']));
    client.close();
  });

  // With authentication (here a stand-in that trusts a test header; a real one verifies a
  // session or a token), the key is scopedIdempotencyKey(principal, Idempotency-Key): derived
  // on the server, so a client can only ever collide with itself.
  describe('the example Worker with an authenticated principal', () => {
    const worker = createWorker((c) => c.req.header('X-Test-Principal'));
    const fetchWorker = (url: string, init: RequestInit) => worker.request(url, init, env);

    it('a repeated request id of the same caller and message is delivered once', async () => {
      const roomId = `worker-${crypto.randomUUID()}`;
      const { client, received } = await listen(roomId);
      const post = postTo(fetchWorker, roomId);
      const alice = { 'X-Test-Principal': 'alice', 'Idempotency-Key': 'r1' };

      expect((await post('once', alice)).status).toBe(200);
      expect((await post('once', alice)).status).toBe(200);
      expect((await post('next', { ...alice, 'Idempotency-Key': 'r2' })).status).toBe(200);

      await vi.waitFor(() => expect(received).toEqual(['once', 'next']));
      client.close();
    });

    it("another caller's request id cannot suppress a broadcast", async () => {
      const roomId = `worker-${crypto.randomUUID()}`;
      const { client, received } = await listen(roomId);
      const post = postTo(fetchWorker, roomId);

      expect((await post('claimed', { 'X-Test-Principal': 'mallory', 'Idempotency-Key': 'r1' })).status).toBe(200);
      expect((await post('legitimate', { 'X-Test-Principal': 'alice', 'Idempotency-Key': 'r1' })).status).toBe(200);

      await vi.waitFor(() => expect(received).toEqual(['claimed', 'legitimate']));
      client.close();
    });

    it('the same caller reusing a request id for another message gets 409', async () => {
      const roomId = `worker-${crypto.randomUUID()}`;
      const { client, received } = await listen(roomId);
      const post = postTo(fetchWorker, roomId);
      const alice = { 'X-Test-Principal': 'alice', 'Idempotency-Key': 'r1' };

      expect((await post('first', alice)).status).toBe(200);
      const conflict = await post('second', alice);
      expect(conflict.status).toBe(409);
      expect(await conflict.text()).toBe('Idempotency-Key was already used for a different message');
      expect((await post('after', { ...alice, 'Idempotency-Key': 'r2' })).status).toBe(200);

      await vi.waitFor(() => expect(received).toEqual(['first', 'after']));
      client.close();
    });
  });

  // The reviewed probe: over RPC a TypedArray stays a TypedArray. The same key with another
  // Uint16Array is a conflict, not a silent duplicate.
  it('over RPC, the same key with another TypedArray rejects as a conflict', async () => {
    const stub = env.BROADCAST_MESSAGE.getByName(`typed-${crypto.randomUUID()}`);
    const rpc = stub as unknown as Rpc;

    await rpc.broadcast(new Uint16Array([0x100]) as unknown as string, { idempotencyKey: 'k' });
    const error = await rpc
      .broadcast(new Uint16Array([0x200]) as unknown as string, { idempotencyKey: 'k' })
      .catch((caught: unknown) => caught);

    expect(isIdempotencyKeyConflict(error)).toBe(true);
  });

  // Over RPC the conflict arrives as a plain Error; isIdempotencyKeyConflict recognizes it.
  // (workerd also logs the rejection as an uncaught exception of the object; the run passes.)
  it('over RPC, a conflict rejects with an error isIdempotencyKeyConflict recognizes', async () => {
    const stub = env.BROADCAST_MESSAGE.getByName(`conflict-${crypto.randomUUID()}`);
    const { client, received } = await connect(stub, 'user1');
    const rpc = stub as unknown as Rpc;

    await rpc.broadcast('first', { idempotencyKey: 'k' });
    const error = await rpc.broadcast('second', { idempotencyKey: 'k' }).catch((caught: unknown) => caught);
    await rpc.broadcast('done');

    expect(isIdempotencyKeyConflict(error)).toBe(true);
    await vi.waitFor(() => expect(received).toEqual(['first', 'done']));
    client.close();
  });

  // retryable() is applied in a static block when the module loads (the module would not load
  // on a runtime without cloudflare:durable-objects). workerd refuses unmarked methods later in
  // the same RPC session of a marked one; separate calls on one stub are separate sessions, so
  // the unmarked fetch still runs after a marked broadcast: a plain request and an upgrade.
  // (No call here may throw inside the object: an exception there is reported by workerd as an
  // unhandled error, which fails `vitest run` even when every test passes.)
  it('after a retryable() broadcast, the same stub still serves fetch', async () => {
    const stub = env.BROADCAST_MESSAGE.getByName(`mark-${crypto.randomUUID()}`);
    const rpc = stub as unknown as Rpc;
    await rpc.broadcast('x', { idempotencyKey: 'k' });

    const res = await stub.fetch('http://localhost/unknown');
    expect(res).toBeInstanceOf(Response);
    expect(res.status).toBe(404);
    await res.body?.cancel();
    const { client } = await connect(stub, 'user1');
    client.close();
  });
});

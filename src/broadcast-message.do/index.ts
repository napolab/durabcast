import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { createApp } from './app';
import { checkBroadcastMessage, messageDigest } from './message-digest';
import {
  type Alarm,
  DEFAULT_INTERVAL,
  DEFAULT_TIMEOUT,
  IdempotencyKeyConflictError,
  type KeyEntry,
  type RecentKeys,
  RoomDidNotSettleError,
  type RoomEffect,
  type RoomEvent,
  type Snapshot,
  alarmOf,
  checkIdempotencyKey,
  createRoomMachine,
  isStale,
  lastSeenOf,
  rebuild,
  settle,
  toRoomConfig,
} from './room-machine';

import type { Env } from 'hono';
import type { BroadcastMessageOptions, BroadcastOptions, WebSocketAttachment } from './types';

// The ctx.storage key of the recent idempotency keys (the newest MAX_RECENT_KEYS, oldest first),
// each `{ key, digest }` (a plain string: a key stored by an earlier version, see KeyEntry).
export const RECENT_KEYS_STORAGE_KEY = 'durabcast:recent-idempotency-keys';

type BroadcastMessageAppType = ReturnType<typeof createApp>;
class BroadcastMessage<E extends Env = Env> extends DurableObject<E['Bindings']> {
  // Automatic retries: the runtime may run broadcast() again when the connection drops after
  // the call reached the object. Exactly-once per idempotencyKey, at-least-once without one.
  // The mark is on this function: an override in a subclass must call retryable() itself.
  static {
    retryable(BroadcastMessage.prototype.broadcast);
  }

  protected options: BroadcastMessageOptions = {
    clientMessages: 'relay',
    autoClose: true,
    autoCloseStrategy: 'alarm',
    interval: DEFAULT_INTERVAL,
    timeout: DEFAULT_TIMEOUT,
    requestResponsePair: {
      request: 'ping',
      response: 'pong',
    },
  };
  protected get CLIENT_MESSAGES(): 'relay' | 'ignore' {
    return this.options.clientMessages ?? 'relay';
  }
  protected get AUTO_CLOSE() {
    return this.options.autoClose ?? true;
  }
  protected get AUTO_CLOSE_STRATEGY(): 'alarm' | 'lazy' {
    return this.options.autoCloseStrategy ?? 'alarm';
  }
  protected get INTERVAL() {
    return this.options.interval ?? DEFAULT_INTERVAL;
  }
  protected get TIMEOUT() {
    return this.options.timeout ?? DEFAULT_TIMEOUT;
  }
  protected get REQUEST_RESPONSE_PAIR() {
    return new WebSocketRequestResponsePair(
      this.options.requestResponsePair?.request ?? 'ping',
      this.options.requestResponsePair?.response ?? 'pong',
    );
  }

  /**
   * @deprecated The connection set is no longer mirrored in memory (#25): it is
   * `this.ctx.getWebSockets()`, read on every event. This getter returns a fresh set of its
   * open sockets (a socket the server has closed is listed by the runtime until the peer acks).
   */
  protected get sessions(): Set<WebSocket> {
    return new Set(this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN));
  }
  private app = createApp({
    createRoom: this.createRoom.bind(this),
  });

  // Public, typed as the base class's own `ctx` (DurableObjectState<{}>): workers-types made
  // the state generic over its props (before retryable(), which this class needs anyway), so a
  // plain DurableObjectState (props unknown) no longer fits the base. The constructor still
  // takes what the runtime passes, as the base does.
  // biome-ignore lint/complexity/noBannedTypes: the base class's default Props
  public declare ctx: DurableObjectState<{}>;

  constructor(
    ctx: DurableObjectState,
    public env: E['Bindings'],
  ) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(this.onStart.bind(this));
  }

  protected async onStart(): Promise<void> {
    this.ctx.setWebSocketAutoResponse(this.REQUEST_RESPONSE_PAIR);
  }

  /**
   * Accepts a socket into the room. Without a `uid` (#26: an anonymous viewer) one is
   * generated with `crypto.randomUUID()`.
   */
  protected async createRoom(roomId: string, uid: string = crypto.randomUUID()): Promise<WebSocket> {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    // Storage I/O keeps the input gate closed, so no other event interleaves before dispatch.
    const alarm = alarmOf(await this.ctx.storage.getAlarm());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      roomId,
      uid,
      connectedAt: new Date(),
    } satisfies WebSocketAttachment);
    this.dispatch({ kind: 'connected', socket: server, uid }, alarm);

    return client;
  }

  /**
   * Called once for every socket `createRoom` accepts, right after it is accepted and before
   * any broadcast reaches it (#26). Override it to send an initial message, e.g. the latest
   * version so the client can catch up over HTTP: `ws.send(JSON.stringify({ version }))`.
   *
   * It is called, not awaited: `createRoom` returns without waiting for a returned promise.
   * A throw, or a rejection of the returned promise, closes that socket with 1011.
   * The default does nothing.
   */
  protected onConnect(ws: WebSocket, attachment: WebSocketAttachment): void | Promise<void> {}

  /**
   * Sends `message` to every open socket in the room, or to those `options.uid` /
   * `options.excludes` select.
   *
   * With `options.idempotencyKey`, a key the room has seen with the same message among its
   * last 256 keys delivers nothing, so a call the runtime retries is delivered once. The keys
   * are kept in `ctx.storage` (`RECENT_KEYS_STORAGE_KEY`) with a SHA-256 digest of their
   * message, and the call returns a promise because it digests the message and reads them
   * first. Without a key the call is synchronous, and a retried call delivers again.
   *
   * The same key with a different message (or a key stored by a version before digests,
   * whose message is unknown) is a conflict: nothing is delivered or stored, the conflict is
   * logged and the promise rejects with `IdempotencyKeyConflictError`. A key claimed first
   * therefore never drops a later, different message silently.
   *
   * A key longer than `MAX_IDEMPOTENCY_KEY_LENGTH` (128) characters throws
   * `IdempotencyKeyTooLongError` (a `TypeError`) synchronously, before anything is delivered.
   * So does a keyed call whose message is not a string, an ArrayBuffer or an ArrayBufferView
   * (a plain `TypeError`; RPC callers have no static type). A view is digested as the bytes it
   * covers, the bytes it is sent as.
   */
  broadcast(message: string | ArrayBuffer, options: BroadcastOptions = {}): void | Promise<void> {
    const { excludes = [], uid = [], idempotencyKey } = options;
    const target = { uid, excludes };
    if (idempotencyKey === undefined) {
      this.dispatch({ kind: 'published', data: message, target }, { kind: 'unknown' });
      return;
    }
    checkIdempotencyKey(idempotencyKey);
    checkBroadcastMessage(message);
    // The digest first: it is not storage I/O, so other events may run while it is computed.
    // The storage read and the dispatch after it stay one step: storage I/O keeps the input
    // gate closed, so no other event interleaves between them.
    return messageDigest(message).then((digest) =>
      this.ctx.storage.get<KeyEntry[]>(RECENT_KEYS_STORAGE_KEY).then((entries) => {
        const refused = this.dispatch(
          { kind: 'publishedOnce', data: message, target, key: idempotencyKey, digest },
          { kind: 'unknown' },
          { kind: 'stored', entries: entries ?? [] },
        );
        if (refused.length === 0) return;
        console.warn('durabcast: idempotencyKey conflict, nothing delivered', idempotencyKey);
        throw new IdempotencyKeyConflictError(idempotencyKey);
      }),
    );
  }

  isAliveSocket(ws: WebSocket): boolean {
    const state: WebSocketAttachment = ws.deserializeAttachment();
    const lastSeenAt = lastSeenOf({
      connectedAt: state.connectedAt.getTime(),
      autoResponseAt: this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? null,
    });

    return !isStale({ lastSeenAt }, Date.now(), this.TIMEOUT);
  }

  // A client frame is relayed to every open socket (the sender included) or dropped, as the
  // `clientMessages` option says (#22). It does not go through this.broadcast().
  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    this.dispatch({ kind: 'clientMessage', socket: ws, data: message }, { kind: 'unknown' });
  }

  // The close is replied to with the same code (normalized to one ws.close() accepts) and reason.
  webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): void {
    this.dispatch({ kind: 'peerClosed', socket: ws, code, reason }, { kind: 'unknown' });
  }

  // The socket is closed with 1011.
  webSocketError(ws: WebSocket, error: unknown): void {
    console.error('durabcast: webSocketError', error);
    this.dispatch({ kind: 'errored', socket: ws }, { kind: 'unknown' });
  }

  fetch(request: Request): Response | Promise<Response> {
    return this.app.request(request, undefined, this.env);
  }

  async alarm(): Promise<void> {
    // The alarm that is firing has been consumed: none is scheduled while alarm() runs.
    this.dispatch({ kind: 'alarmFired' }, { kind: 'none' });
  }

  // ---- driver: the only impure part of the room (see ./room-machine.ts)

  private snapshot(alarm: Alarm, recent: RecentKeys): Snapshot<WebSocket> {
    return {
      now: Date.now(),
      alarm,
      recent,
      sockets: this.ctx.getWebSockets().map((socket) => {
        const attachment: WebSocketAttachment = socket.deserializeAttachment();
        return {
          socket,
          open: socket.readyState === WebSocket.OPEN,
          uid: attachment.uid,
          connectedAt: attachment.connectedAt.getTime(),
          autoResponseAt: this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? null,
        };
      }),
    };
  }

  // One synchronous loop for every handler: rebuild, apply the event, run fx to a fixpoint
  // (in rounds, linear in the room's size). Nothing is awaited in between, so no other event
  // can observe a half-settled room.
  // The settle bound (2 * fx(room).length) grows with the room; hitting it means a modelling
  // bug, which is logged rather than thrown out of an RPC or a WebSocket handler. Every effect
  // already run stays done, and the next event rebuilds the room from the runtime.
  // `recent`: only a keyed broadcast reads the idempotency keys; every other handler leaves
  // them unknown, and the room then never writes them.
  // Returns the keys the room refused (`refuse` effects run): a keyed broadcast rejects its
  // call for them once the room settled.
  private dispatch(
    event: RoomEvent<WebSocket>,
    alarm: Alarm,
    recent: RecentKeys = { kind: 'unknown' },
  ): readonly string[] {
    const machine = createRoomMachine<WebSocket>(
      toRoomConfig({
        clientMessages: this.CLIENT_MESSAGES,
        autoClose: this.AUTO_CLOSE,
        autoCloseStrategy: this.AUTO_CLOSE_STRATEGY,
        interval: this.INTERVAL,
        timeout: this.TIMEOUT,
      }),
    );
    const refused: string[] = [];
    const run = (effect: RoomEffect<WebSocket>): RoomEvent<WebSocket> => {
      if (effect.kind === 'refuse') refused.push(effect.key);
      return this.run(effect);
    };
    try {
      settle(machine.transition(rebuild(this.snapshot(alarm, recent)), event), machine, run);
    } catch (error) {
      if (!(error instanceof RoomDidNotSettleError)) throw error;
      console.error('durabcast: room did not settle', error);
    }
    return refused;
  }

  private run(effect: RoomEffect<WebSocket>): RoomEvent<WebSocket> {
    switch (effect.kind) {
      // Nothing to do here: dispatch records the key, and broadcast rejects its call.
      case 'refuse':
        return { kind: 'refused', key: effect.key };
      // A throwing send fails only that socket: the room closes it and keeps delivering (#24).
      case 'send':
        try {
          effect.socket.send(effect.data);
          return { kind: 'sent', socket: effect.socket };
        } catch {
          return { kind: 'sendFailed', socket: effect.socket };
        }
      // onConnect is called, not awaited (#26): awaiting a non-storage promise would open the
      // input gate in the middle of this loop. A later rejection is its own event.
      case 'greet':
        try {
          const result = this.onConnect(effect.socket, effect.socket.deserializeAttachment());
          Promise.resolve(result).catch((error: unknown) => {
            console.error('durabcast: onConnect rejected', error);
            this.dispatch({ kind: 'greetFailed', socket: effect.socket }, { kind: 'unknown' });
          });
          return { kind: 'greeted', socket: effect.socket };
        } catch (error) {
          console.error('durabcast: onConnect threw', error);
          return { kind: 'greetFailed', socket: effect.socket };
        }
      // The socket may already be closed by the runtime (a reply to a peer close): nothing to do.
      case 'close':
        try {
          effect.socket.close(effect.code, effect.reason);
        } catch {}
        return { kind: 'closeDone', socket: effect.socket };
      // Storage writes are ordered and the output gate holds outgoing messages until they are
      // durable, so the completion is dispatched without awaiting.
      case 'remember':
        this.ctx.storage
          .put(RECENT_KEYS_STORAGE_KEY, effect.entries)
          .catch((error: unknown) => console.error('durabcast: remembering idempotency keys failed', error));
        return { kind: 'remembered' };
      case 'setAlarm':
        this.ctx.storage
          .setAlarm(effect.at)
          .catch((error: unknown) => console.error('durabcast: setAlarm failed', error));
        return { kind: 'alarmSet', at: effect.at };
      default: {
        const _exhaustive: never = effect;
        return _exhaustive;
      }
    }
  }
}

export { scopedIdempotencyKey } from './message-digest';
export {
  IdempotencyKeyConflictError,
  IdempotencyKeyTooLongError,
  isIdempotencyKeyConflict,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MAX_RECENT_KEYS,
  RoomDidNotSettleError,
} from './room-machine';
export {
  BroadcastMessage,
  type BroadcastMessageOptions,
  type WebSocketAttachment,
  type BroadcastOptions,
  type BroadcastMessageAppType,
};

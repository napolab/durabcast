import { DurableObject } from 'cloudflare:workers';
import { createApp } from './app';
import {
  type Alarm,
  DEFAULT_INTERVAL,
  DEFAULT_TIMEOUT,
  RoomDidNotSettleError,
  type RoomEffect,
  type RoomEvent,
  type Snapshot,
  alarmOf,
  createRoomMachine,
  isStale,
  lastSeenOf,
  rebuild,
  settle,
  toRoomConfig,
} from './room-machine';

import type { Env } from 'hono';
import type { BroadcastMessageOptions, BroadcastOptions, WebSocketAttachment } from './types';

type BroadcastMessageAppType = ReturnType<typeof createApp>;
class BroadcastMessage<E extends Env = Env> extends DurableObject<E['Bindings']> {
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

  constructor(
    public ctx: DurableObjectState,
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

  broadcast(message: string | ArrayBuffer, options: BroadcastOptions = {}): void {
    const { excludes = [], uid = [] } = options;
    this.dispatch({ kind: 'published', data: message, target: { uid, excludes } }, { kind: 'unknown' });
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

  private snapshot(alarm: Alarm): Snapshot<WebSocket> {
    return {
      now: Date.now(),
      alarm,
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

  // One synchronous loop for every handler: rebuild, apply the event, run fx to a fixpoint.
  // Nothing is awaited in between, so no other event can observe a half-settled room.
  // The settle bound (2 * fx(room).length) grows with the room; hitting it means a modelling
  // bug, which is logged rather than thrown out of an RPC or a WebSocket handler. Every effect
  // already run stays done, and the next event rebuilds the room from the runtime.
  private dispatch(event: RoomEvent<WebSocket>, alarm: Alarm): void {
    const machine = createRoomMachine<WebSocket>(
      toRoomConfig({
        clientMessages: this.CLIENT_MESSAGES,
        autoClose: this.AUTO_CLOSE,
        autoCloseStrategy: this.AUTO_CLOSE_STRATEGY,
        interval: this.INTERVAL,
        timeout: this.TIMEOUT,
      }),
    );
    try {
      settle(machine.transition(rebuild(this.snapshot(alarm)), event), machine, (effect) => this.run(effect));
    } catch (error) {
      if (!(error instanceof RoomDidNotSettleError)) throw error;
      console.error('durabcast: room did not settle', error);
    }
  }

  private run(effect: RoomEffect<WebSocket>): RoomEvent<WebSocket> {
    switch (effect.kind) {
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

export { RoomDidNotSettleError } from './room-machine';
export {
  BroadcastMessage,
  type BroadcastMessageOptions,
  type WebSocketAttachment,
  type BroadcastOptions,
  type BroadcastMessageAppType,
};

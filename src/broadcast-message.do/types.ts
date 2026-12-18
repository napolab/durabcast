type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends Record<string, unknown> ? DeepPartial<T[K]> : T[K];
};
export type BroadcastMessageOptions = DeepPartial<{
  /**
   * What the default `webSocketMessage` does with a frame a client sends (#22).
   * - `'relay'` (default): send it to every open socket in the room, the sender included.
   * - `'ignore'`: drop it. Only `broadcast()` (for example over RPC from a Worker) publishes.
   *
   * An overridden `webSocketMessage` is not affected.
   */
  clientMessages: 'relay' | 'ignore';
  /**
   * Close sockets that have not sent the `requestResponsePair` ping within `timeout` ms.
   * Default `true`.
   */
  autoClose: boolean;
  /**
   * How `autoClose` finds stale sockets (#23).
   * - `'alarm'` (default): an alarm wakes the object every `interval` ms and closes them. A
   *   stale socket is closed within `timeout + interval`, but the alarm keeps waking a room
   *   whose sockets are all idle, so it is billed for duration instead of hibernating.
   * - `'lazy'`: no alarm. Stale sockets are closed on the next connect, `broadcast()` or client
   *   frame, before anything is delivered, so a stale socket never receives a message. A room
   *   where nothing happens keeps its stale sockets open (and hibernated) until then.
   *   `interval` is not used.
   */
  autoCloseStrategy: 'alarm' | 'lazy';
  /** ms between alarms with `autoCloseStrategy: 'alarm'`. Default 30 000. */
  interval: number;
  /** ms without a ping after which a socket is stale. Default 60 000. */
  timeout: number;
  requestResponsePair: {
    request: string;
    response: string;
  };
}>;
export type WebSocketAttachment = {
  roomId: string;
  uid: string;
  connectedAt: Date;
};
export type BroadcastOptions = {
  uid?: string[];
  excludes?: WebSocket[];
};

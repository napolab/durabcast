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
  autoClose: boolean;
  interval: number;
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

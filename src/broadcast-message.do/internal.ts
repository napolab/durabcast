import type { BroadcastMessageAppType, BroadcastMessageOptions, BroadcastOptions, WebSocketAttachment } from '.';

export interface InternalBroadcastMessage extends DurableObject {
  // constants
  readonly CLIENT_MESSAGES: 'relay' | 'ignore';
  readonly AUTO_CLOSE: boolean;
  readonly AUTO_CLOSE_STRATEGY: 'alarm' | 'lazy';
  readonly INTERVAL: number;
  readonly TIMEOUT: number;
  readonly REQUEST_RESPONSE_PAIR: WebSocketRequestResponsePair;

  // user custom options
  options: BroadcastMessageOptions;

  // internal state (the connection set is ctx.getWebSockets(), rebuilt per event: #25)
  app: BroadcastMessageAppType;

  // internal methods
  onStart(): Promise<void>;
  createRoom(roomId: string, uid?: string): Promise<WebSocket>;
  onConnect(ws: WebSocket, attachment: WebSocketAttachment): void | Promise<void>;

  // public methods
  broadcast(message: string, options?: BroadcastOptions): void | Promise<void>;
  isAliveSocket(ws: WebSocket): boolean;
  alarm(): Promise<void>;
  webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): void;
  webSocketError(ws: WebSocket, error: unknown): void;
}

// The digest a keyed broadcast remembers next to its idempotencyKey: the same key with
// another digest is a conflict, not a duplicate (see room-machine.ts). Computed by the driver
// with WebCrypto, so the room machine stays pure; the result is passed in the event.
//
// SHA-256 of a one-byte tag ('s' for a string, 'b' for binary) and the message bytes (a string
// as UTF-8), as 64 lowercase hex digits (MESSAGE_DIGEST_LENGTH). The tag keeps a text frame
// and a binary frame with the same bytes apart: clients receive them differently.
// Binary is an ArrayBuffer or a view (a TypedArray or DataView: TypeScript accepts one where
// an ArrayBuffer is expected, RPC keeps it a view, and ws.send sends the bytes it covers).
// A view is digested as exactly those bytes, never copied element by element: that copy
// truncates each element to 8 bits, so Uint16Array([0x100]) and Uint16Array([0x200]) would
// collide and the second would be dropped as a duplicate instead of refused as a conflict.
// Only the message is digested, not the target (uid / excludes).

const TEXT_TAG = 0x73; // 's'
const BINARY_TAG = 0x62; // 'b'

/** What a broadcast can send: a text frame, or a binary frame from a buffer or a view. */
export type BroadcastPayload = string | ArrayBuffer | ArrayBufferView;

const bytesOf = (message: BroadcastPayload): Uint8Array => {
  if (typeof message === 'string') return new TextEncoder().encode(message);
  if (ArrayBuffer.isView(message)) return new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
  return new Uint8Array(message);
};

const taggedBytes = (message: BroadcastPayload): Uint8Array => {
  const body = bytesOf(message);
  const tagged = new Uint8Array(body.length + 1);
  tagged[0] = typeof message === 'string' ? TEXT_TAG : BINARY_TAG;
  tagged.set(body, 1);
  return tagged;
};

const hex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');

export const messageDigest = async (message: BroadcastPayload): Promise<string> =>
  hex(await crypto.subtle.digest('SHA-256', taggedBytes(message)));

/**
 * Throws a `TypeError` unless `message` is a string, an ArrayBuffer or an ArrayBufferView.
 * Over RPC a message has no static type, and anything else (an array, a plain object) would be
 * digested from a lossy copy, so a keyed broadcast checks this before it reads storage.
 */
export const checkBroadcastMessage = (message: unknown): void => {
  if (typeof message === 'string' || message instanceof ArrayBuffer || ArrayBuffer.isView(message)) return;
  throw new TypeError('message must be a string, an ArrayBuffer or an ArrayBufferView');
};

/**
 * An idempotencyKey scoped to the caller: SHA-256 of `JSON.stringify([principal, requestId])`
 * as 64 hex characters (within `MAX_IDEMPOTENCY_KEY_LENGTH`). `principal` must be who your
 * authentication says is calling (never a value the client merely asserts); `requestId` may
 * come from the client (an `Idempotency-Key` header, say). Two callers can then never share a
 * key, whatever request ids they send, and the JSON encoding keeps the parts apart (no
 * separator collision such as `a:b` + `c` vs `a` + `b:c`).
 */
export const scopedIdempotencyKey = async (principal: string, requestId: string): Promise<string> =>
  hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([principal, requestId]))));

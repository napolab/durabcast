import { checkBroadcastMessage, messageDigest, scopedIdempotencyKey } from './message-digest';

// Known vectors (computed with `shasum -a 256` / node:crypto, not WebCrypto): SHA-256 of a
// one-byte tag ('s' for a string, 'b' for an ArrayBuffer) and the message bytes.
describe('messageDigest', () => {
  it.each([
    {
      name: 'an empty string',
      message: '',
      expected: '043a718774c572bd8a25adbeb1bfcd5c0256ae11cecf9f9c3f925d0e52beaf89',
    },
    { name: 'ASCII', message: 'hello', expected: 'e199871663d7739b7983b5b15bd4adc39157a5dd5a5274931e94659b760be53d' },
    {
      name: 'multi-byte characters (UTF-8)',
      message: '€😀',
      expected: 'cec2708bfc1a759da261c1b501d9552b692e0df1848758a3f802203e25d9cd5a',
    },
    // the first byte is 0x03: every byte is padded to two hex digits
    {
      name: 'a leading zero nibble',
      message: 'd',
      expected: '03042cf8100db386818cee4ff0f2972431a62ed78edbd09ac08accfabbefd818',
    },
  ])('a string: SHA-256 of "s" and its UTF-8 bytes, in lowercase hex: $name', async ({ message, expected }) => {
    expect(await messageDigest(message)).toBe(expected);
  });

  it.each([
    { name: 'empty', bytes: [], expected: '3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d' },
    {
      name: 'bytes',
      bytes: [0, 1, 15, 16, 255],
      expected: '3482199f0515a6a2a092474a275bc3a3869044e850bacb0af8efd6dbccaea2fb',
    },
  ])('an ArrayBuffer: SHA-256 of "b" and its bytes: $name', async ({ bytes, expected }) => {
    expect(await messageDigest(new Uint8Array(bytes).buffer)).toBe(expected);
  });

  // A view (TypedArray, DataView) is sent as the bytes it covers, so its digest is the digest
  // of those bytes as an ArrayBuffer. Copying it element by element (new Uint8Array(view))
  // would truncate each element to 8 bits: Uint16Array([0x100]) and Uint16Array([0x200]) would
  // collide, and the second would be dropped as a duplicate instead of a conflict.
  it.each([
    { name: 'Uint16Array([0x100])', view: new Uint16Array([0x100]) },
    { name: 'Uint16Array([0x200])', view: new Uint16Array([0x200]) },
    { name: 'Float32Array([1.5])', view: new Float32Array([1.5]) },
    { name: 'Float32Array([1.2])', view: new Float32Array([1.2]) },
    { name: 'a Uint8Array', view: new Uint8Array([0, 1, 15, 16, 255]) },
    {
      name: 'a subarray (offset into a larger buffer)',
      view: new Uint8Array([9, 9, 0, 1, 15, 16, 255, 9]).subarray(2, 7),
    },
    { name: 'a DataView over part of a buffer', view: new DataView(new Uint8Array([9, 1, 2, 3, 9]).buffer, 1, 3) },
  ])('a view: the digest of the bytes it covers, as an ArrayBuffer: $name', async ({ view }) => {
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength).slice().buffer;
    expect(await messageDigest(view)).toBe(await messageDigest(bytes));
  });

  it.each([
    { name: 'Uint16Array 0x100 vs 0x200', a: new Uint16Array([0x100]), b: new Uint16Array([0x200]) },
    { name: 'Float32Array 1.5 vs 1.2', a: new Float32Array([1.5]), b: new Float32Array([1.2]) },
  ])('views with different bytes differ: $name', async ({ a, b }) => {
    expect(await messageDigest(a)).not.toBe(await messageDigest(b));
  });

  // a known vector: the subarray [0, 1, 15, 16, 255] has the ArrayBuffer vector above
  it('a subarray view: SHA-256 of "b" and the bytes it covers', async () => {
    const view = new Uint8Array([7, 0, 1, 15, 16, 255, 7]).subarray(1, 6);
    expect(await messageDigest(view)).toBe('3482199f0515a6a2a092474a275bc3a3869044e850bacb0af8efd6dbccaea2fb');
  });

  // the tag keeps a text and a binary frame with the same bytes apart: they reach the client
  // as different messages, so the same key with the other one is a conflict
  it('the same bytes as text and as binary differ', async () => {
    const text = 'abc';
    const binary = new TextEncoder().encode(text).buffer;
    expect(await messageDigest(text)).not.toBe(await messageDigest(binary));
  });
});

// Over RPC a message has no static type: an array or a plain object would reach the digest
// (and be copied lossily). A keyed broadcast refuses anything but a string, an ArrayBuffer or
// a view, before it reads storage.
describe('checkBroadcastMessage', () => {
  it.each([
    { name: 'a string', message: 'hello' },
    { name: 'an empty string', message: '' },
    { name: 'an ArrayBuffer', message: new ArrayBuffer(2) },
    { name: 'a Uint8Array', message: new Uint8Array([1]) },
    { name: 'a Uint16Array', message: new Uint16Array([1]) },
    { name: 'a DataView', message: new DataView(new ArrayBuffer(1)) },
  ])('accepts $name', ({ message }) => {
    expect(() => checkBroadcastMessage(message)).not.toThrow();
  });

  it.each([
    { name: 'an array', message: [1, 2] },
    { name: 'a plain object', message: { a: 1 } },
    { name: 'a number', message: 1 },
    { name: 'null', message: null },
    { name: 'undefined', message: undefined },
  ])('refuses $name with a TypeError', ({ message }) => {
    expect(() => checkBroadcastMessage(message)).toThrow(TypeError);
    expect(() => checkBroadcastMessage(message)).toThrow(
      'message must be a string, an ArrayBuffer or an ArrayBufferView',
    );
  });
});

// A key derived on the server from who is calling and the caller's own request id: one caller
// cannot claim another caller's key, whatever request id it sends.
describe('scopedIdempotencyKey', () => {
  it('is SHA-256 of the JSON array [principal, requestId], in lowercase hex', async () => {
    expect(await scopedIdempotencyKey('alice', 'req-1')).toBe(
      '83704a2215f70d77d7fdda2fd244e6e226b1c671e73c5fa490788b25cbcdf2d5',
    );
  });

  // a separator would collide: 'a:b' + 'c' and 'a' + 'b:c' both join to 'a:b:c'
  it('keeps the two parts apart (no separator collision)', async () => {
    expect(await scopedIdempotencyKey('a:b', 'c')).toBe(
      '358764dfbc5efad2c64674a46b3583737a21e87b1dd69ec6232d898e9f81ec27',
    );
    expect(await scopedIdempotencyKey('a', 'b:c')).toBe(
      '86182bd4092aab21f1101cdd6ee595dc53aa8cd52fc53aa0040221eed96ba549',
    );
  });

  it('another principal with the same request id gets another key', async () => {
    expect(await scopedIdempotencyKey('mallory', 'req-1')).not.toBe(await scopedIdempotencyKey('alice', 'req-1'));
  });
});

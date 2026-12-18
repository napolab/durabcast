/**
 * undici fetch では `new Response(null, { status: 101 })` がエラーになるので `@cloudflare/vitest-plugin` に乗っかることにする
 * cf: https://leaysgur.github.io/posts/2023/04/19/150218/
 **/

import { hc } from 'hono/client';
import { createApp } from '.';

const mockService = {
  createRoom: vi.fn(),
};

const app = createApp(mockService);

describe('Room Creation API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('successfully creates a room and establishes a WebSocket connection', async () => {
    const mockWebSocket = new WebSocket('ws://example.com');
    mockService.createRoom.mockResolvedValue(mockWebSocket);

    const response = await app.request('http://localhost/rooms/testRoom?uid=testUser', {
      headers: {
        Upgrade: 'websocket',
      },
    });

    expect(response.status).toBe(101);
    expect(response.webSocket).toBe(mockWebSocket);
    expect(mockService.createRoom).toHaveBeenCalledWith('testRoom', 'testUser');
  });

  it('generates a uid when the uid query parameter is missing (#26)', async () => {
    const mockWebSocket = new WebSocket('ws://example.com');
    mockService.createRoom.mockResolvedValue(mockWebSocket);

    const response = await app.request('http://localhost/rooms/testRoom', {
      headers: {
        Upgrade: 'websocket',
      },
    });

    expect(response.status).toBe(101);
    expect(mockService.createRoom).toHaveBeenCalledWith('testRoom', expect.stringMatching(/^[0-9a-f-]{36}$/));
  });

  it('returns 400 when uid query parameter is invalid', async () => {
    const response = await app.request('http://localhost/rooms/testRoom?uid=', {
      headers: {
        Upgrade: 'websocket',
      },
    });

    expect(response.status).toBe(400);
  });

  it('returns 400 when uid query parameter is repeated', async () => {
    const response = await app.request('http://localhost/rooms/testRoom?uid=a&uid=b', {
      headers: {
        Upgrade: 'websocket',
      },
    });

    expect(response.status).toBe(400);
    expect(mockService.createRoom).not.toHaveBeenCalled();
  });

  it('passes the roomId path parameter and the uid through unchanged', async () => {
    const mockWebSocket = new WebSocket('ws://example.com');
    mockService.createRoom.mockResolvedValue(mockWebSocket);

    const response = await app.request('http://localhost/rooms/room%201?uid=user%201', {
      headers: {
        Upgrade: 'websocket',
      },
    });

    expect(response.status).toBe(101);
    expect(mockService.createRoom).toHaveBeenCalledWith('room 1', 'user 1');
  });

  it('keeps the typed client input of the room route', () => {
    const client = hc<ReturnType<typeof createApp>>('http://localhost/');

    expectTypeOf(client.rooms[':roomId'].$get)
      .parameter(0)
      .toEqualTypeOf<{ query: { uid?: string } } & { param: { roomId: string } }>();
    // a call that passes the uid, as before #26, still type-checks
    expectTypeOf({ query: { uid: 'u' }, param: { roomId: 'r' } }).toMatchTypeOf<
      Parameters<(typeof client.rooms)[':roomId']['$get']>[0]
    >();
    expectTypeOf({ query: {}, param: { roomId: 'r' } }).toMatchTypeOf<
      Parameters<(typeof client.rooms)[':roomId']['$get']>[0]
    >();
  });

  it('handles service error correctly', async () => {
    mockService.createRoom.mockRejectedValue(new Error('Service Error'));
    const response = await app.request('http://localhost/rooms/testRoom?uid=testUser', {
      headers: {
        Upgrade: 'websocket',
      },
    });

    expect(response.status).toBe(500);
  });
});

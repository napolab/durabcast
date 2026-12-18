import { Hono } from 'hono';
import { hc } from 'hono/client';
import { validator } from 'hono/validator';
import { uidQueryValidator } from './broadcast-message.do/app/uid-query';
import { upgrade } from './middleware/upgrade';

import {
  type BroadcastMessage,
  type BroadcastMessageAppType,
  MAX_IDEMPOTENCY_KEY_LENGTH,
} from './broadcast-message.do';

type Env = {
  Bindings: {
    BROADCAST_MESSAGE: DurableObjectNamespace<BroadcastMessage>;
  };
};

const app = new Hono<Env>();

const route = app
  .get('/rooms/:roomId', upgrade(), uidQueryValidator(), async (c) => {
    const roomId = c.req.param('roomId');
    const query = c.req.valid('query');
    const id = c.env.BROADCAST_MESSAGE.idFromName(roomId);
    const stub = c.env.BROADCAST_MESSAGE.get(id);

    const client = hc<BroadcastMessageAppType>(new URL('/', c.req.url).toString(), {
      fetch: stub.fetch.bind(stub),
    });

    const res = await client.rooms[':roomId'].$get(
      { query: { uid: query.uid }, param: { roomId } },
      { init: { headers: c.req.raw.headers } },
    );

    return new Response(null, {
      webSocket: res.webSocket,
      status: res.status,
      headers: res.headers,
      statusText: res.statusText,
    });
  })
  .post(
    '/rooms/:roomId/broadcast',
    validator('json', (body: unknown, c) => {
      if (typeof body !== 'object' || body === null || !('message' in body) || typeof body.message !== 'string') {
        return c.text('Invalid body: message must be a string', 400);
      }

      return { message: body.message };
    }),
    async (c) => {
      // a stub from the namespace is retried by the runtime (automatic retries)
      const stub = c.env.BROADCAST_MESSAGE.getByName(c.req.param('roomId'), {
        retry: { maxRetries: 3, timeoutMs: 5_000 },
      });

      // one key per message: a retried call carries the same key and delivers nothing twice.
      // broadcast() refuses a key longer than MAX_IDEMPOTENCY_KEY_LENGTH, so check the header first.
      const idempotencyKey = c.req.header('Idempotency-Key') ?? crypto.randomUUID();
      if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
        return c.text(`Idempotency-Key must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`, 400);
      }
      await stub.broadcast(c.req.valid('json').message, { idempotencyKey });
      return c.json(null, 200);
    },
  );

export type AppType = typeof route;
export default app;
export * from './broadcast-message.do';

import { type Context, Hono } from 'hono';
import { hc } from 'hono/client';
import { validator } from 'hono/validator';
import { uidQueryValidator } from './broadcast-message.do/app/uid-query';
import { upgrade } from './middleware/upgrade';

import {
  type BroadcastMessage,
  type BroadcastMessageAppType,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  isIdempotencyKeyConflict,
  scopedIdempotencyKey,
} from './broadcast-message.do';

type Env = {
  Bindings: {
    BROADCAST_MESSAGE: DurableObjectNamespace<BroadcastMessage>;
  };
};

// Who is calling, as your authentication established it: a session's user id, the subject of
// a JWT whose signature you verified, ... Never a value the client merely asserts (a plain
// header, a query parameter): the idempotency key is scoped to it.
export type Authenticate = (c: Context<Env>) => string | undefined | Promise<string | undefined>;

export const createWorker = (authenticate: Authenticate) =>
  new Hono<Env>()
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

        // The client's request id is never the key itself: one client could then claim a key
        // another will use and suppress its broadcast. The key is derived here, scoped to the
        // authenticated caller, so a client can only collide with itself. Without a principal
        // each request gets its own key. Either way a runtime retry of the call reuses it.
        const requestId = c.req.header('Idempotency-Key');
        if (requestId !== undefined && requestId.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
          return c.text(`Idempotency-Key must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`, 400);
        }
        const principal = await authenticate(c);
        const idempotencyKey =
          principal !== undefined && requestId !== undefined
            ? await scopedIdempotencyKey(principal, requestId)
            : crypto.randomUUID();

        try {
          await stub.broadcast(c.req.valid('json').message, { idempotencyKey });
        } catch (error) {
          // the caller reused its request id for another message: nothing was delivered
          if (isIdempotencyKeyConflict(error)) {
            return c.text('Idempotency-Key was already used for a different message', 409);
          }
          throw error;
        }
        return c.json(null, 200);
      },
    );

// The example has no authentication, so it has no principal and does not use a client's
// Idempotency-Key. Pass your own `authenticate` to scope the client's request ids to callers.
const app = createWorker(() => undefined);

export type AppType = ReturnType<typeof createWorker>;
export default app;
export * from './broadcast-message.do';

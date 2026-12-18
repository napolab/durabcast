# DurabCast

`DurabCast` is a library for easily handling WebSockets with Cloudflare Durable Objects. It simplifies the setup and management of WebSocket connections by implementing complex configurations out of the box.

## Features

- **Connection Monitoring and Auto-Close**

  - Monitor and close idle connections automatically.
  - `interval` and `timeout` can be configured through options.
  - Choose how idle sockets are found with `autoCloseStrategy`: a periodic alarm (`'alarm'`, default) or a check on the next event that lets the Durable Object hibernate (`'lazy'`).
  - Opt-out of auto-closing by setting `autoClose` to `false`.

- **Client-Side Keep-Alive with `pingWebSocket`**

  - Use the `pingWebSocket` function on the client side to send periodic ping messages.
  - Ensures the connection remains active when `autoClose` is enabled on the server.

- **Message Broadcasting**

  - Broadcast messages to other connected clients.
  - Choose whether client frames are relayed (`clientMessages: 'relay'`, the default) or dropped (`'ignore'`).
  - Override `webSocketMessage` to customize message handling.

- **Connection Alive Check**

  - Use `isAliveSocket` to check if a connection is still alive.

## Installation

```sh
npm install durabcast
```

## TypeScript Setup

To use `DurabCast` with TypeScript, you need to generate types for your Cloudflare Workers runtime environment. Instead of using the static `@cloudflare/workers-types` package, we recommend using `wrangler types` which generates types based on your specific configuration.

### Generate Types

Run the following command to generate types:

```sh
npx wrangler types
```

This will create a `worker-configuration.d.ts` file in your project root, which includes:
- Types for your specific Cloudflare Workers runtime based on your compatibility date
- Types for your bindings defined in `wrangler.toml`
- Types for any module rules specified in your configuration

### TypeScript Configuration

Make sure your `tsconfig.json` includes the generated types file:

```json
{
  "compilerOptions": {
    "target": "ESNext",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "skipLibCheck": true,
    "lib": ["ESNext"]
  },
  "include": ["src/**/*", "worker-configuration.d.ts"]
}
```

### Package Scripts

Add the type generation command to your `package.json` scripts:

```json
{
  "scripts": {
    "cf-typegen": "wrangler types",
    "build": "wrangler types && your-build-command",
    "dev": "wrangler types && wrangler dev"
  }
}
```

It's recommended to run `wrangler types` before any TypeScript compilation or development commands to ensure your types are up-to-date.

### Development Workflow

For local development, you can integrate type generation into your development workflow:

```sh
# Generate types and start development server
npm run cf-typegen && npm run dev

# Or create a combined script
npm run dev  # if your dev script includes wrangler types
```

### CI/CD Integration

For Continuous Integration, you have two options:

#### Option 1: Commit the generated types file
Commit your `worker-configuration.d.ts` file to version control. This ensures consistent types across all environments:

```sh
# Generate types locally
npm run cf-typegen

# Commit the generated file
git add worker-configuration.d.ts
git commit -m "Update worker types"
```

#### Option 2: Generate types in CI
Generate types during the CI process:

```yaml
# Example GitHub Actions workflow
- name: Install dependencies
  run: npm ci

- name: Generate types
  run: npm run cf-typegen

- name: Type check
  run: npm run typecheck

- name: Build
  run: npm run build
```

**Note:** Type generation typically takes only a few seconds, so either approach works well depending on your team's preferences.

## Basic Usage

Here is a simple example to get started with `DurabCast`.

### Setup Steps

1. Install the library:
   ```sh
   npm install durabcast
   ```

2. Generate TypeScript types for your Worker configuration:
   ```sh
   npx wrangler types
   ```

3. Configure your project files as shown below.

### `wrangler.toml`

```toml
name = "sample"
main = "src/index.ts"
compatibility_date = "2024-07-18"

[[durable_objects.bindings]]
class_name = "BroadcastMessage"
name = "BROADCAST_MESSAGE"

[[migrations]]
tag = "v1"
new_classes = ["BroadcastMessage"]
```

### `index.ts`

The example validates input with `hono/validator`, so it needs no extra dependency. Any Hono validator (for example `@hono/zod-validator`) works the same way.

```ts
import { BroadcastMessage, type BroadcastMessageAppType } from "durabcast";
import { Hono } from "hono";
import { hc } from "hono/client";
import { validator } from "hono/validator";
import { upgrade } from "durabcast/helpers/upgrade";

type Env = {
  Bindings: {
    BROADCAST_MESSAGE: DurableObjectNamespace<BroadcastMessage>;
  };
};

const app = new Hono<Env>();

const route = app
  .get(
    "/rooms/:roomId",
    upgrade(),
    validator("query", (query, c) => {
      // uid is optional: an anonymous viewer gets a generated one
      const uid = query.uid ?? crypto.randomUUID();
      if (typeof uid !== "string" || uid.length === 0) {
        return c.text("uid, when given, must be a non-empty string", 400);
      }
      return { uid };
    }),
    async (c) => {
      const roomId = c.req.param("roomId");
      const uid = c.req.valid("query").uid;
      const id = c.env.BROADCAST_MESSAGE.idFromName(roomId);
      const stub = c.env.BROADCAST_MESSAGE.get(id);

      const baseURL = new URL("/", c.req.url);
      const client = hc<BroadcastMessageAppType>(baseURL.toString(), {
        fetch: stub.fetch.bind(stub),
      });

      const res = await client.rooms[":roomId"].$get(
        { query: { uid }, param: { roomId } },
        { init: { headers: c.req.raw.headers } },
      );

      return new Response(null, {
        webSocket: res.webSocket,
        status: res.status,
        headers: res.headers,
        statusText: res.statusText,
      });
    },
  )
  .post(
    "/rooms/:roomId/broadcast",
    validator("json", (body: unknown, c) => {
      if (
        typeof body !== "object" ||
        body === null ||
        !("message" in body) ||
        typeof body.message !== "string"
      ) {
        return c.text("message must be a string", 400);
      }
      return { message: body.message };
    }),
    async (c) => {
      const roomId = c.req.param("roomId");
      const id = c.env.BROADCAST_MESSAGE.idFromName(roomId);
      const stub = c.env.BROADCAST_MESSAGE.get(id);

      await stub.broadcast(c.req.valid("json").message);
      return c.json(null, 200);
    },
  );

export { BroadcastMessage };
```

## Client-Side Keep-Alive with `pingWebSocket`

When the `autoClose` feature is enabled on the server side, the server automatically closes idle connections after a specified timeout. To ensure that the client connection remains active, you can use the `pingWebSocket` function on the client side to send periodic ping messages.

### `pingWebSocket` Function

The `pingWebSocket` function sends a ping message to the server at regular intervals. This keeps the connection alive by resetting the idle timeout on the server side.

#### Usage

```typescript
import { pingWebSocket } from "durabcast/helpers/client";

const ws = new WebSocket("wss://your-server.com/rooms/room123");

// Start sending ping messages every 30 seconds
const unsubscribe = pingWebSocket(ws, { interval: 30000, ping: "ping" });

// To stop sending pings, call the unsubscribe function
// unsubscribe();
```

#### Parameters

- **`ws`**: The WebSocket instance to send ping messages through.
- **`options`** (optional): An object to configure the ping behavior.
  - **`interval`**: The interval (in milliseconds) at which to send ping messages. Defaults to `10000` (10 seconds).
  - **`ping`**: The ping message to send. Defaults to `'ping'`.

### Benefits

- **Keeps Connection Alive**: Ensures that the server recognizes the connection as active.
- **Prevents Unintentional Disconnections**: Avoids the connection being closed by the server's auto-close mechanism due to inactivity.
- **Configurable**: Allows customization of the ping interval and message.

### Example

```typescript
import { pingWebSocket } from "durabcast/helpers/client";

const ws = new WebSocket("wss://your-server.com/rooms/room123");

ws.onopen = () => {
  // Start sending pings every 30 seconds
  const unsubscribe = pingWebSocket(ws, {
    interval: 30000,
    ping: "keep-alive",
  });

  // Handle incoming messages
  ws.onmessage = (event) => {
    console.log("Received:", event.data);
  };

  // Optionally, stop sending pings when needed
  // unsubscribe();
};
```

## Advanced Usage

### Extending the `BroadcastMessage` Class

You can extend the `BroadcastMessage` class to customize the behavior of your WebSocket connections.

```ts
import { BroadcastMessage, type BroadcastMessageOptions } from "durabcast";

class CustomBroadcastMessage extends BroadcastMessage {
  protected options: BroadcastMessageOptions = {
    interval: 30000, // Check every 30 seconds
    timeout: 60000, // Close connection if idle for 60 seconds
    autoClose: true, // Enable auto-close
    requestResponsePair: {
      request: "ping",
      response: "pong",
    },
  };

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    // Broadcast message to other clients
    this.broadcast(message, {
      excludes: [ws],
    });
  }
}

// Use CustomBroadcastMessage in your Durable Object binding
```

### Combining with `pingWebSocket`

When `autoClose` is enabled, it's important to ensure that the client sends periodic messages to keep the connection alive. By using `pingWebSocket` on the client side, you can automatically send these keep-alive messages.

#### Server-Side Configuration

```ts
class CustomBroadcastMessage extends BroadcastMessage {
  protected options: BroadcastMessageOptions = {
    autoClose: true, // Enable auto-close
    interval: 30000, // Check every 30 seconds
    timeout: 60000, // Close if idle for 60 seconds
    requestResponsePair: {
      request: "ping",
      response: "pong",
    },
  };

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    // Handle ping-pong messages internally
    if (message === this.REQUEST_RESPONSE_PAIR.request) {
      ws.send(this.REQUEST_RESPONSE_PAIR.response);
      return;
    }

    // Broadcast other messages
    this.broadcast(message, { excludes: [ws] });
  }
}
```

#### Client-Side Usage

```typescript
import { pingWebSocket } from "durabcast/helpers/client";

const ws = new WebSocket("wss://your-server.com/rooms/room123");

ws.onopen = () => {
  // Start sending pings to keep the connection alive
  const unsubscribe = pingWebSocket(ws, {
    interval: 30000, // Every 30 seconds
    ping: "ping", // Must match server's expected request
  });

  ws.onmessage = (event) => {
    // Handle incoming messages
    console.log("Received:", event.data);
  };
};
```

### Why Use `pingWebSocket` with `autoClose`

- **Seamless Integration**: `pingWebSocket` is designed to work with the server's `autoClose` feature, ensuring connections remain active as needed.
- **Resource Optimization**: By automatically closing idle connections, the server conserves resources, and `pingWebSocket` ensures that active clients are not disconnected.
- **Consistency**: Using standardized ping messages simplifies the client-server communication protocol.

## API

### Connection Monitoring and Auto-Close

The library monitors connections and can automatically close idle ones based on the configured `interval` and `timeout`. This behavior can be turned off by setting `autoClose` to `false` in the options.

A socket is idle (stale) when it has not sent the `requestResponsePair` ping (see [`pingWebSocket`](#client-side-keep-alive-with-pingwebsocket)) for `timeout` ms. The runtime answers the ping without waking the Durable Object and records when it did. Other client frames do not count. A stale socket is closed with code `1000` and reason `"idle timeout"`.

#### Choosing `autoCloseStrategy`

| | `'alarm'` (default) | `'lazy'` |
|---|---|---|
| How stale sockets are found | An alarm wakes the Durable Object every `interval` ms and closes them. | On the next connect, `broadcast()` or client frame, before anything is delivered. |
| Hibernation | The alarm wakes the object every `interval` ms while any socket is open. A room of idle viewers is billed for duration instead of hibernating. | The library never sets an alarm, so an idle room stays hibernated. |
| How long a stale socket stays open | At most `timeout + interval`. | Until the next event in the room, with no upper bound in a quiet room. |
| Can a stale socket receive a message? | Yes, until the next alarm closes it. | No: it is closed before the delivery. |
| `interval` | Used | Ignored |
| Your own `alarm()` | Shares the single alarm with the library: it sets one when none is scheduled and re-arms it while sockets are open. It never deletes an alarm, also not when the room empties, so an alarm you set survives; the next `alarm()` on an empty room does not re-arm. | Left alone: the library neither sets nor deletes the alarm. |

Pick `'lazy'` when the cost of keeping a room awake matters more than closing idle sockets promptly. This is the case, for example, for rooms with many long-lived viewers who rarely receive messages. With `'alarm'`, a longer `interval` reduces the wake-ups but keeps stale sockets open for longer.

```ts
class LazyBroadcastMessage extends BroadcastMessage {
  protected options: BroadcastMessageOptions = {
    autoClose: true,
    autoCloseStrategy: "lazy", // no alarm: stale sockets are closed on the next event
    timeout: 60000,
  };
}
```

Under `'lazy'`, a `webSocketMessage` override that does not call `super.webSocketMessage()` or `this.broadcast()` does not trigger the check on client frames.

When you switch an existing namespace from `'alarm'` to `'lazy'`, an alarm that is already scheduled still fires once. Under `'lazy'` it closes nothing and does not re-arm.

#### Example

```ts
import { BroadcastMessage, type BroadcastMessageOptions } from "durabcast";

class CustomBroadcastMessage extends BroadcastMessage {
  protected options: BroadcastMessageOptions = {
    interval: 30000, // Check every 30 seconds
    timeout: 60000, // Close connection if idle for 60 seconds
    autoClose: true, // Enable auto-close
    requestResponsePair: {
      request: "ping",
      response: "pong",
    },
  };

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    // Handle ping-pong messages internally
    if (message === this.REQUEST_RESPONSE_PAIR.request) {
      ws.send(this.REQUEST_RESPONSE_PAIR.response);
      return;
    }

    // Broadcast other messages
    this.broadcast(message, {
      excludes: [ws],
    });
  }
}

// In your Durable Object binding, use CustomBroadcastMessage
export { CustomBroadcastMessage as BroadcastMessage };
```

### Message Broadcasting

Messages can be broadcasted to other connected clients. You can override the `webSocketMessage` method to customize how messages are handled.

```ts
class CustomBroadcastMessage extends BroadcastMessage {
  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    // Custom message handling logic
    this.broadcast(message, {
      excludes: [ws],
    });
  }
}
```

### Client Messages (`clientMessages`)

The `clientMessages` option decides what the default `webSocketMessage` does with a frame that a client sends:

| Value               | Behaviour                                                                     |
| ------------------- | ----------------------------------------------------------------------------- |
| `'relay'` (default) | The frame is sent to every open socket in the room, **the sender included**.  |
| `'ignore'`          | The frame is dropped. Nothing is sent to anyone.                              |

`broadcast()` is not affected by this option: it always delivers.

Relayed frames are delivered by the room directly and do not go through `this.broadcast()`. If you overrode `broadcast` to observe or filter client frames, override `webSocketMessage` instead. An overridden `webSocketMessage` replaces the default handler, so `clientMessages` has no effect on it.

With `'ignore'` the Durable Object still wakes up for every client frame (and is billed for it). The frame is only dropped. To keep a client from waking the object, do not send frames from it.

#### Publish only over RPC

To make a room read-only for clients, so that only your Worker can publish (for example after it authenticates or validates a request), set `clientMessages: 'ignore'` and call `broadcast()` over RPC:

```ts
import { BroadcastMessage, type BroadcastMessageOptions } from "durabcast";

export class ReadOnlyRoom extends BroadcastMessage {
  protected options: BroadcastMessageOptions = {
    clientMessages: "ignore", // clients can listen, not publish
  };
}
```

```ts
// in your Worker (see Basic Usage for the full app)
app.post("/rooms/:roomId/broadcast", async (c) => {
  // authenticate / validate here
  const stub = c.env.BROADCAST_MESSAGE.get(
    c.env.BROADCAST_MESSAGE.idFromName(c.req.param("roomId")),
  );
  await stub.broadcast(await c.req.text());
  return c.json(null, 200);
});
```

Auto-responses such as `ping` / `pong` (`requestResponsePair`) are answered by the runtime and keep working in either mode.

### Connecting Without a `uid` and Greeting a Socket (`onConnect`)

`uid` is optional. `GET /rooms/:roomId` without `?uid=` (for example a read-only viewer) is accepted, and the socket gets a generated uid (`crypto.randomUUID()`). An empty `?uid=` or a repeated `uid` is still rejected with `400`. `createRoom(roomId)` called directly without a uid does the same.

Override `onConnect(ws, attachment)` to send an initial message to every socket the room accepts. It runs right after the socket is accepted, before any broadcast reaches it. A common pattern is "signal + pull": tell the client the latest version so that it can catch up over HTTP.

```ts
import { BroadcastMessage, type WebSocketAttachment } from "durabcast";

export class VersionedRoom extends BroadcastMessage {
  protected onConnect(ws: WebSocket, attachment: WebSocketAttachment): void {
    ws.send(JSON.stringify({ type: "hello", uid: attachment.uid, version: 42 }));
  }
}
```

- `onConnect` is **called, not awaited**. If it returns a promise, `createRoom` (and so the `101` response) does not wait for it. Send what you already have synchronously. If you must read storage first, start the read in `onConnect` and send when it resolves.
- A throw, or a rejection of the returned promise, is logged and closes that socket with code `1011` (`"internal error"`). The other sockets are not affected.
- Prefer `ws.send` for a message meant for this socket only. `this.broadcast()` also works inside `onConnect`, and reaches the new socket as well.
- The default `onConnect` does nothing.

### Socket Failures and the Close Handshake

One failing socket never stops the room:

- **A `send` that throws** (for example, a socket the runtime has already errored) closes that socket with code `1011` (`"internal error"`), and `broadcast()` still delivers to every other socket. `broadcast()` itself does not throw.
- **`webSocketError`** logs the error and closes the socket with code `1011`.
- **`webSocketClose`** replies to the peer's close frame with the same code and reason, which completes the close handshake. A code that `ws.close()` cannot send (`1004`, `1005` "no status", `1006` "abnormal", `1015`, or anything outside `1000`–`4999`) is replied as `1000`.

Workers with a `compatibility_date` of `2026-04-07` or later (the `web_socket_auto_reply_to_close` flag) already reply to a close frame in the runtime. The library's reply is then a harmless no-op (and any error `close()` throws is caught). On earlier compatibility dates, such as the `2024-07-18` in the example above, the reply is what completes the handshake.

If you override `webSocketClose` or `webSocketError`, call `super` so that the room is cleaned up:

```ts
class CustomBroadcastMessage extends BroadcastMessage {
  webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): void {
    console.log("closed", code, reason);
    super.webSocketClose(ws, code, reason, wasClean);
  }
}
```

### Connection Alive Check

The `isAliveSocket` method checks if a connection is still alive.

```ts
const isAlive = this.isAliveSocket(ws);
if (!isAlive) {
  ws.close();
}
```

## Extending the `BroadcastMessage` Class

When extending the `BroadcastMessage` class, you can access and modify the `options` field to customize the behavior of your WebSocket connections.

### `options`

The `options` field allows you to configure the behavior of your WebSocket connections. It is a protected field, meaning it can be accessed and modified within any class that extends `BroadcastMessage`.

#### Fields

- **`interval`**: The interval (in milliseconds) at which to check for idle connections. Used only with `autoCloseStrategy: 'alarm'`.
- **`timeout`**: The timeout (in milliseconds) after which idle connections are closed.
- **`autoClose`**: A boolean indicating whether to automatically close idle connections. Set to `false` to opt out of this behavior.
- **`autoCloseStrategy`**: `'alarm'` (default) or `'lazy'`. Sets how `autoClose` finds idle connections. See [Choosing `autoCloseStrategy`](#choosing-autoclosestrategy).
- **`requestResponsePair`**: An object containing `request` and `response` strings used for ping-pong style connection checks.

### Protected Methods and Fields

These protected methods and fields are available within any class that extends `BroadcastMessage`:

- **`AUTO_CLOSE`**: Returns the value of `options.autoClose`, defaulting to `true` if not set.
- **`AUTO_CLOSE_STRATEGY`**: Returns the value of `options.autoCloseStrategy`, defaulting to `'alarm'` if not set.
- **`INTERVAL`**: Returns the value of `options.interval`, defaulting to `30000` (30 seconds) if not set.
- **`TIMEOUT`**: Returns the value of `options.timeout`, defaulting to `60000` (60 seconds) if not set.
- **`onConnect(ws, attachment)`**: Called once for every socket `createRoom` accepts. The default does nothing. See [Connecting Without a `uid` and Greeting a Socket](#connecting-without-a-uid-and-greeting-a-socket-onconnect).
- **`REQUEST_RESPONSE_PAIR`**: Returns a `WebSocketRequestResponsePair` object using the `options.requestResponsePair` values, defaulting to `'ping'` and `'pong'` if not set.
- **`sessions`** *(deprecated)*: A `Set` of the open sockets in `this.ctx.getWebSockets()`. The connection set is no longer kept in memory: every event rebuilds the room from `ctx.getWebSockets()`, the socket attachments and storage, so it survives hibernation. Read `this.ctx.getWebSockets()` directly instead. Because `sessions` is now a getter, a subclass that redeclares it as a field (`protected sessions = new Set()`) no longer compiles (TS2610): remove that line.

### Example

```ts
class CustomBroadcastMessage extends BroadcastMessage {
  protected options: BroadcastMessageOptions = {
    interval: 30000, // Check every 30 seconds
    timeout: 60000, // Close connection if idle for 60 seconds
    autoClose: true, // Enable auto-close
    requestResponsePair: {
      request: "ping",
      response: "pong",
    },
  };

  protected get AUTO_CLOSE() {
    return this.options.autoClose ?? true;
  }

  protected get INTERVAL() {
    return this.options.interval ?? 30000;
  }

  protected get TIMEOUT() {
    return this.options.timeout ?? 60000;
  }

  protected get REQUEST_RESPONSE_PAIR() {
    return new WebSocketRequestResponsePair(
      this.options.requestResponsePair?.request ?? "ping",
      this.options.requestResponsePair?.response ?? "pong",
    );
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    // Handle ping-pong messages
    if (message === this.REQUEST_RESPONSE_PAIR.request) {
      ws.send(this.REQUEST_RESPONSE_PAIR.response);
      return;
    }

    // Custom message handling logic
    this.broadcast(message, {
      excludes: [ws],
    });
  }
}
```

## License

MIT License. See [LICENSE](./LICENSE) for more information.

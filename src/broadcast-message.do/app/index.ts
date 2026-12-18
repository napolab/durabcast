import { Hono } from 'hono';
import { uidQueryValidator } from './uid-query';

type Service = {
  createRoom(roomId: string, uid: string): Promise<WebSocket>;
};
export const createApp = (service: Service) => {
  const app = new Hono();

  return app.get('/rooms/:roomId', uidQueryValidator(), async (c) => {
    const query = c.req.valid('query');
    const webSocket = await service.createRoom(c.req.param('roomId'), query.uid);

    return new Response(null, { status: 101, webSocket });
  });
};

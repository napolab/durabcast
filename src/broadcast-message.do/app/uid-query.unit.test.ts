import { Hono } from 'hono';
import { type UidQuery, parseUidQuery, uidQueryValidator } from './uid-query';

type Row = {
  name: string;
  query: Record<string, string | string[]>;
  expected: UidQuery | undefined;
};

describe('parseUidQuery', () => {
  it.each<Row>([
    { name: 'a single uid', query: { uid: 'user1' }, expected: { uid: 'user1' } },
    { name: 'a uid with spaces', query: { uid: 'user 1' }, expected: { uid: 'user 1' } },
    { name: 'a uid next to other keys', query: { uid: 'u', other: 'x' }, expected: { uid: 'u' } },
    // #26: an anonymous viewer gets a generated uid
    { name: 'a missing uid', query: {}, expected: { uid: 'generated' } },
    { name: 'a missing uid next to other keys', query: { other: 'x' }, expected: { uid: 'generated' } },
    { name: 'an empty uid', query: { uid: '' }, expected: undefined },
    { name: 'a repeated uid', query: { uid: ['a', 'b'] }, expected: undefined },
    { name: 'a repeated uid with one value', query: { uid: ['a'] }, expected: undefined },
  ])('parses $name', ({ query, expected }) => {
    expect(parseUidQuery(query, () => 'generated')).toStrictEqual(expected);
  });
});

describe('uidQueryValidator', () => {
  const app = new Hono().get('/', uidQueryValidator(), (c) => c.json(c.req.valid('query')));

  it('passes a valid uid on as the validated query', async () => {
    const response = await app.request('/?uid=user1&other=x');

    expect(response.status).toBe(200);
    expect(await response.json()).toStrictEqual({ uid: 'user1' });
  });

  it('generates a uid with crypto.randomUUID() when none is given (#26)', async () => {
    const response = await app.request('/?other=x');

    expect(response.status).toBe(200);
    const { uid } = await response.json<UidQuery>();
    expect(uid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const again = await (await app.request('/')).json<UidQuery>();
    expect(again.uid).not.toBe(uid);
  });

  it.each(['/?uid=', '/?uid=a&uid=b'])('rejects %s with a plain-text 400', async (path) => {
    const response = await app.request(path);

    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Invalid query: uid, when given, must be a single non-empty string');
  });
});

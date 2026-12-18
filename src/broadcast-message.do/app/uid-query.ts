import { validator } from 'hono/validator';

export type UidQuery = { readonly uid: string };

type RawQuery = Readonly<Record<string, string | string[]>>;

/** A uid is one non-empty `uid` query value; a missing, empty or repeated uid is rejected. */
export const parseUidQuery = (query: RawQuery): UidQuery | undefined => {
  const uid = query.uid;
  if (typeof uid !== 'string' || uid.length === 0) return undefined;

  return { uid };
};

type UidQueryInput = {
  in: { query: { uid: string } };
  out: { query: UidQuery };
};

/**
 * `hono/validator` for `?uid=`. The explicit input type keeps the typed client input at
 * `{ query: { uid: string } }`; the inferred one would widen it to `string | string[]`.
 */
export const uidQueryValidator = () =>
  validator<unknown, string, string, 'query', UidQuery, UidQuery, string, UidQueryInput>('query', (query, c) => {
    const parsed = parseUidQuery(query);
    if (parsed === undefined) return c.text('Invalid query: uid must be a single non-empty string', 400);

    return parsed;
  });

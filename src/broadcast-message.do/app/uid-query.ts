import { validator } from 'hono/validator';

export type UidQuery = { readonly uid: string };

type RawQuery = Readonly<Record<string, string | string[]>>;

/**
 * A uid is one non-empty `uid` query value. A missing uid is generated (#26: anonymous
 * viewers); an empty or repeated uid is rejected.
 */
export const parseUidQuery = (query: RawQuery, generate: () => string): UidQuery | undefined => {
  const uid = query.uid;
  if (uid === undefined) return { uid: generate() };
  if (typeof uid !== 'string' || uid.length === 0) return undefined;

  return { uid };
};

type UidQueryInput = {
  in: { query: { uid?: string } };
  out: { query: UidQuery };
};

/**
 * `hono/validator` for `?uid=`. The explicit input type keeps the typed client input at
 * `{ query: { uid?: string } }`; the inferred one would widen it to `string | string[]`.
 * `ValidatorBound` only loosens the constraint hono derives the input from (it requires every
 * output key); the validated output stays `UidQuery`.
 */
type ValidatorBound = { readonly uid?: string };
export const uidQueryValidator = () =>
  validator<unknown, string, string, 'query', UidQuery, ValidatorBound, string, UidQueryInput>('query', (query, c) => {
    const parsed = parseUidQuery(query, () => crypto.randomUUID());
    if (parsed === undefined) return c.text('Invalid query: uid, when given, must be a single non-empty string', 400);

    return parsed;
  });

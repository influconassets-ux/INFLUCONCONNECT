import { isUniqueViolation } from './channel.service';

/**
 * Connecting a bot that is already connected must be a 409 the owner can
 * act on, not a 500. It was a 500: drizzle wraps what pg throws in a
 * DrizzleQueryError and puts the original on `cause`, so the code this
 * check looks for was never on the object it was given.
 */
describe('isUniqueViolation', () => {
  /** What drizzle actually hands up, shape for shape. */
  function wrapped(cause: unknown): Error {
    const error = new Error('Failed query: insert into "channel" ...');
    (error as { cause?: unknown }).cause = cause;
    return error;
  }

  it('matches the bare pg error', () => {
    expect(isUniqueViolation({ code: '23505' })).toBe(true);
  });

  it('matches through the DrizzleQueryError wrapper', () => {
    expect(isUniqueViolation(wrapped({ code: '23505' }))).toBe(true);
  });

  it('matches through two layers of wrapping', () => {
    expect(isUniqueViolation(wrapped(wrapped({ code: '23505' })))).toBe(true);
  });

  it('does not match a different postgres error', () => {
    expect(isUniqueViolation(wrapped({ code: '23503' }))).toBe(false);
  });

  it('does not match an error carrying no code at all', () => {
    expect(isUniqueViolation(new Error('network'))).toBe(false);
  });

  it('is safe on null, undefined and a string', () => {
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation(undefined)).toBe(false);
    expect(isUniqueViolation('23505')).toBe(false);
  });

  /** A cycle in `cause` must not hang the request thread. */
  it('terminates on a cyclic cause chain', () => {
    const a = new Error('a');
    const b = new Error('b');
    (a as { cause?: unknown }).cause = b;
    (b as { cause?: unknown }).cause = a;
    expect(isUniqueViolation(a)).toBe(false);
  });
});

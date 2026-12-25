/**
 * Matching database errors in tests, whatever the driver wraps them in.
 *
 * Postgres is the thing under test in this package: every rule here is a
 * constraint, a trigger or a row-level security policy, and a test proves it
 * by provoking the error and reading what came back. That made the tests
 * depend on the shape of the driver's error, which is not ours to control.
 *
 * Drizzle 0.45 proved the point. It began wrapping query failures, so the
 * thrown error's `message` is now `Failed query: DELETE FROM ...` and the
 * reason Postgres gave — `permission denied for table audit_log` — moved to
 * `cause`. Thirteen tests went red while the database was still refusing
 * every single operation exactly as it should. The rules never changed; only
 * the packaging around the error did.
 *
 * So assert against the whole chain rather than one message. A test that says
 * "this must fail because the audit log is append-only" should keep passing
 * however many layers a future driver wraps around that sentence.
 */

/** The deepest `cause` chain worth walking before assuming a cycle. */
const MAX_DEPTH = 10;

/**
 * A readable line for something thrown that is not an `Error`.
 *
 * Postgres drivers do throw plain objects on occasion, and a test that fails
 * because of one should say what it saw rather than `[object Object]`.
 */
function describeNonError(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return value.toString();
  }
  try {
    return JSON.stringify(value) ?? Object.prototype.toString.call(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/** Every message in an error's `cause` chain, outermost first. */
function messageChain(error: unknown): string[] {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;

  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    if (current === null || current === undefined || seen.has(current)) break;
    seen.add(current);

    if (current instanceof Error) {
      messages.push(current.message);
      current = current.cause;
      continue;
    }

    messages.push(describeNonError(current));
    break;
  }

  return messages;
}

/**
 * A validator for `assert.rejects` that matches `pattern` against the thrown
 * error *or any error it wraps*.
 *
 * Throws rather than returning false when nothing matches, so a failure names
 * the pattern and prints the chain it searched instead of the bare
 * "The validation function is expected to return true".
 */
export function dbError(pattern: RegExp): (error: unknown) => true {
  return (error: unknown): true => {
    const messages = messageChain(error);
    if (messages.some((message) => pattern.test(message))) return true;

    throw new Error(
      `Expected a database error matching ${String(pattern)}, but none of the ` +
        `${messages.length} message(s) in the cause chain matched:\n` +
        messages.map((message, index) => `  [${index}] ${message}`).join('\n'),
    );
  };
}

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import {
  hasErrorReporter,
  redactSecrets,
  reportError,
  setErrorReporter,
  type ErrorReport,
} from './reporting.ts';

afterEach(() => {
  setErrorReporter(null);
});

describe('the reporter registry', () => {
  it('does nothing when no reporter is installed', () => {
    assert.equal(hasErrorReporter(), false);
    // The assertion is that this does not throw.
    reportError(new Error('nobody is listening'));
  });

  it('passes the error and the report through', () => {
    const seen: { error: unknown; report: ErrorReport }[] = [];
    setErrorReporter((error, report) => seen.push({ error, report }));

    const boom = new Error('boom');
    reportError(boom, { requestId: 'req-1', status: 500 });

    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.error, boom);
    assert.deepEqual(seen[0]?.report, { requestId: 'req-1', status: 500 });
  });

  it('replaces rather than accumulates reporters', () => {
    let first = 0;
    let second = 0;
    setErrorReporter(() => void first++);
    setErrorReporter(() => void second++);

    reportError(new Error('x'));

    assert.equal(first, 0);
    assert.equal(second, 1);
  });

  it('swallows a reporter that throws', () => {
    setErrorReporter(() => {
      throw new Error('the reporter itself is broken');
    });

    // The caller is already handling an error. A second one thrown from here
    // would replace the real failure with this one.
    assert.doesNotThrow(() => reportError(new Error('the real failure')));
  });
});

describe('redactSecrets', () => {
  it('removes a Telegram bot token from an API URL but keeps the bot id', () => {
    const text =
      'request to https://api.telegram.org/bot8114725509:AAHxQ3nK_vLmPqRs7TuVwXyZ01234567890/sendMessage failed';

    const out = redactSecrets(text);

    assert.match(out, /bot8114725509:<redacted>/);
    assert.doesNotMatch(out, /AAHxQ3nK/);
    // The id is retained: it says which bot failed and is not itself secret.
    assert.match(out, /8114725509/);
  });

  it('removes a bot token quoted without the bot prefix', () => {
    const out = redactSecrets('token=8114725509:AAHxQ3nK_vLmPqRs7TuVwXyZ01234567890 rejected');
    assert.doesNotMatch(out, /AAHxQ3nK/);
  });

  it('removes the password from a Postgres URL and keeps the role', () => {
    const out = redactSecrets(
      'could not connect: postgresql://influcon_app:s3cr3tPassw0rdNotReal@ep-x.aws.neon.tech/neondb',
    );

    assert.match(out, /postgresql:\/\/influcon_app:<redacted>@ep-x/);
    assert.doesNotMatch(out, /s3cr3tPassw0rd/);
  });

  it('removes the password from a rediss URL', () => {
    const out = redactSecrets(
      'rediss://default:AbCdEfGhIjKlMnOpQrSt@example-crane.upstash.io:6379',
    );

    assert.match(out, /rediss:\/\/default:<redacted>@/);
    assert.doesNotMatch(out, /AbCdEfGhIjKl/);
  });

  it('removes a bearer token', () => {
    const out = redactSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def');
    assert.equal(out, 'Authorization: Bearer <redacted>');
  });

  it('removes a Google AI key', () => {
    // Shaped like a Google key — the prefix and the length are what the rule
    // matches — but spelled so that no reader has to wonder whether it is
    // one. A high-entropy invented key reads exactly like a leaked key in a
    // diff, and the secret scanner agreed.
    const out = redactSecrets('GET /v1/models?key=AIzaNOT_A_REAL_KEY_EXAMPLE_ONLY_000000');
    assert.doesNotMatch(out, /AIza/);
  });

  it('removes a credential passed as any of the usual query parameters', () => {
    const out = redactSecrets('https://example.test/x?api_key=s3cret&token=t0ken&other=keep');

    assert.doesNotMatch(out, /s3cret/);
    assert.doesNotMatch(out, /t0ken/);
    // Everything that is not a credential survives, or the report is useless.
    assert.match(out, /other=keep/);
  });

  it('leaves ordinary error text alone', () => {
    const text = 'Conversation 7f3a not found in workspace 2c91 (status 404)';
    assert.equal(redactSecrets(text), text);
  });

  it('redacts every occurrence, not just the first', () => {
    const out = redactSecrets(
      'bot1111111:AAHxQ3nK_vLmPqRs7TuVwXyZ01234567890 then bot2222222:AAHyQ4oL_wMnQrSt8UvWxYzA12345678901',
    );

    assert.doesNotMatch(out, /AAHxQ3nK/);
    assert.doesNotMatch(out, /AAHyQ4oL/);
  });
});

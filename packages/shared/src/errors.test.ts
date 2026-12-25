import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  AppError,
  conflict,
  dependencyUnavailable,
  forbidden,
  notFound,
  unauthenticated,
  validationFailed,
} from './errors.ts';

/**
 * What an error says to the person on the other end.
 *
 * This file exists because of a defect found in 1.4: every carefully
 * written conflict message in the product was being replaced by "that
 * change conflicts with the current state" before it reached the caller,
 * because the first argument sets the internal message and the public one
 * fell back to a default. Three screens had buttons that appeared broken.
 *
 * So the split is tested, in both directions: what must be said, and what
 * must never be.
 */

describe('what an error tells the caller', () => {
  it('tells them what the conflict was', () => {
    assert.equal(
      conflict('Another staff member is handling this conversation').publicMessage,
      'Another staff member is handling this conversation',
    );
  });

  it('tells them which field it could not use', () => {
    assert.equal(
      validationFailed('That is more text than one source should hold.').publicMessage,
      'That is more text than one source should hold.',
    );
  });

  it('never says why authentication failed', () => {
    // An expired session, a revoked one and a forged one must be
    // indistinguishable: anything else is an oracle.
    const expired = unauthenticated('session expired at 14:02 for user 41');
    assert.equal(expired.publicMessage, 'Sign in to continue.');
    assert.match(expired.message, /14:02/);
  });

  it('never says what was not found', () => {
    const missing = notFound('Conversation', { id: 'abc' });
    assert.equal(missing.publicMessage, 'Not found.');
    assert.match(missing.message, /Conversation/);
  });

  it('never says which permission was missing', () => {
    const denied = forbidden('needs draft:approve, holds conversation:read');
    assert.equal(denied.publicMessage, 'You do not have access to this.');
    assert.match(denied.message, /draft:approve/);
  });

  it('never names the dependency that is down', () => {
    const down = dependencyUnavailable('redis');
    assert.equal(down.publicMessage, 'A required service is temporarily unavailable.');
    assert.match(down.message, /redis/);
  });

  it('lets a caller state a public message that differs from the internal one', () => {
    const error = new AppError('CONFLICT', 'row version 7 lost to version 8', {
      publicMessage: 'Somebody changed this while you were editing it.',
    });

    assert.equal(error.publicMessage, 'Somebody changed this while you were editing it.');
    assert.equal(error.status, 409);
  });

  it('keeps context out of the message entirely', () => {
    const error = conflict('That content has already been decided on.', {
      sourceId: '7fe65186',
      previousStatus: 'approved',
    });

    assert.doesNotMatch(error.publicMessage, /7fe65186/);
    assert.equal(error.context['sourceId'], '7fe65186');
  });
});

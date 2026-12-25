import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { checkOrigin, normaliseOrigin } from './origin.ts';

const allowlist = ['https://shop.example.com', 'https://example.com:8443', 'http://localhost:3000'];

describe('widget origin allowlist (CH-02, task 1.2.4)', () => {
  it('accepts an exact match', () => {
    const result = checkOrigin('https://shop.example.com', allowlist);

    assert.equal(result.allowed, true);
    assert.equal(result.normalised, 'https://shop.example.com');
  });

  it('tolerates a trailing slash and mixed case, which some clients send', () => {
    assert.equal(checkOrigin('https://SHOP.example.com/', allowlist).allowed, true);
  });

  it('refuses a suffix lookalike', () => {
    // The classic endsWith() bug: evil-example.com ends with example.com.
    assert.equal(checkOrigin('https://evil-shop.example.com', allowlist).allowed, false);
    assert.equal(checkOrigin('https://notexample.com', allowlist).allowed, false);
    assert.equal(checkOrigin('https://example.com.attacker.test', allowlist).allowed, false);
  });

  it('refuses a subdomain that was not listed', () => {
    assert.equal(checkOrigin('https://admin.example.com', allowlist).allowed, false);
  });

  it('refuses the wrong scheme for the same host', () => {
    // An http page must not reach an https-registered workspace.
    assert.equal(checkOrigin('http://shop.example.com', allowlist).allowed, false);
  });

  it('refuses the wrong port', () => {
    assert.equal(checkOrigin('https://example.com', allowlist).allowed, false);
    assert.equal(checkOrigin('https://example.com:8443', allowlist).allowed, true);
  });

  it('refuses the opaque origin a sandboxed frame or file:// page sends', () => {
    const result = checkOrigin('null', allowlist);

    assert.equal(result.allowed, false);
    assert.equal(result.reason, 'malformed');
  });

  it('refuses a missing header rather than defaulting to allow', () => {
    assert.equal(checkOrigin(undefined, allowlist).reason, 'missing');
    assert.equal(checkOrigin('', allowlist).reason, 'missing');
  });

  it('refuses an empty allowlist for every input', () => {
    assert.equal(checkOrigin('https://shop.example.com', []).allowed, false);
  });

  it('treats a wildcard entry as a literal, never as "any"', () => {
    assert.equal(checkOrigin('https://anything.test', ['*']).allowed, false);
    assert.equal(checkOrigin('https://a.example.com', ['https://*.example.com']).allowed, false);
  });

  it('rejects anything that is not a bare origin', () => {
    assert.equal(normaliseOrigin('https://example.com/path'), null);
    assert.equal(normaliseOrigin('https://user:pw@example.com'), null);
    assert.equal(normaliseOrigin('https://example.com?a=1'), null);
    assert.equal(normaliseOrigin('javascript:alert(1)'), null);
    assert.equal(normaliseOrigin('file:///etc/passwd'), null);
    assert.equal(normaliseOrigin('not a url'), null);
  });
});

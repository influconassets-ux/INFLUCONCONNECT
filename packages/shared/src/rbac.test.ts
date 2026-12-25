import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { PERMISSIONS, ROLES, can, decide, permissionsFor, type Permission } from './rbac.ts';

/**
 * These tests are the executable form of PRD section 4. They are written to
 * fail loudly if anyone widens a role quietly.
 */
describe('rbac matrix', () => {
  it('denies any permission not explicitly granted (default-deny)', () => {
    for (const role of ROLES) {
      const granted = new Set(permissionsFor(role));
      for (const permission of PERMISSIONS) {
        if (granted.has(permission)) continue;
        assert.equal(
          can({ role }, permission),
          false,
          `${role} must not hold ${permission} by default`,
        );
      }
    }
  });

  it('keeps staff out of owner-only actions', () => {
    const ownerOnly: Permission[] = [
      'knowledge:write',
      'agent:configure',
      'campaign:start',
      'refund:approve',
      'staff:manage',
      'data:export',
    ];
    for (const permission of ownerOnly) {
      assert.equal(can({ role: 'staff' }, permission), false, `staff must not hold ${permission}`);
      assert.equal(can({ role: 'owner' }, permission), true, `owner must hold ${permission}`);
    }
  });

  it('never lets an InfluCon admin approve drafts, refunds or campaigns', () => {
    // Platform operators do not act inside a customer's commercial decisions,
    // with or without a support grant.
    const forbidden: Permission[] = [
      'draft:approve',
      'refund:approve',
      'campaign:start',
      'lead:write',
      'booking:write',
      'conversation:reply',
      'conversation:takeover',
      'data:export',
    ];
    for (const permission of forbidden) {
      assert.equal(
        can({ role: 'influcon_admin', hasSupportGrant: true }, permission),
        false,
        `influcon_admin must never hold ${permission}, even under a support grant`,
      );
    }
  });

  it('gates admin read access on a live support grant', () => {
    const withoutGrant = decide({ role: 'influcon_admin' }, 'conversation:read');
    assert.equal(withoutGrant.allowed, false);
    assert.equal(withoutGrant.reason, 'support-grant-required');

    const withGrant = decide(
      { role: 'influcon_admin', hasSupportGrant: true },
      'conversation:read',
    );
    assert.equal(withGrant.allowed, true);
  });

  it('keeps platform controls away from owners and staff', () => {
    const platformOnly: Permission[] = ['feature:toggle', 'platform:health', 'workspace:provision'];
    for (const permission of platformOnly) {
      assert.equal(can({ role: 'owner' }, permission), false);
      assert.equal(can({ role: 'staff' }, permission), false);
      assert.equal(can({ role: 'influcon_admin' }, permission), true);
    }
  });

  it('treats an absent grant flag as no grant', () => {
    assert.equal(can({ role: 'influcon_admin', hasSupportGrant: false }, 'knowledge:write'), false);
    assert.equal(can({ role: 'influcon_admin' }, 'knowledge:write'), false);
  });
});

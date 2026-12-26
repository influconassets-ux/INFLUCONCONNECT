import { randomInt } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';

import { sql } from '@influcon/db';
import { conflict, validationFailed, type TenantContext } from '@influcon/shared';

import { AuditService } from '../audit/audit.service';
import { DatabaseService } from '../database/database.service';
import { HashService } from '../crypto/hash.service';

/**
 * Customers, as InfluCon holds them (work package 1.1, requirement IN-04).
 *
 * This is the one part of the platform that is InfluCon's rather than a
 * customer's, and it is written with that in mind: it creates workspaces and
 * owner logins, and it can read how busy a workspace is, but there is no
 * route here that returns a message, a customer's name, or a channel
 * credential. An operator who wants to see a conversation still needs the
 * owner's live support grant and still goes through the inbox.
 *
 * Three rules worth stating, because each is easy to lose later:
 *
 *  - A workspace and its owner are created in one transaction, inside one
 *    database function. A workspace nobody can sign in to is not a partial
 *    success, it is a support ticket.
 *  - InfluCon never chooses the password. It is generated here, shown once,
 *    and never stored in readable form — the hash goes to the database and
 *    the plaintext is returned to the operator's screen and nowhere else.
 *  - The provisioning record goes in InfluCon's own audit log, not the new
 *    customer's. Their log is a record of what they did, and should not open
 *    with an entry about us.
 */

export interface ProvisionInput {
  readonly name: string;
  readonly ownerEmail: string;
  readonly ownerName: string;
}

export interface ProvisionedWorkspace {
  readonly workspaceId: string;
  readonly slug: string;
  readonly ownerEmail: string;
  /**
   * The first password, in plain text.
   *
   * Returned exactly once, from exactly this call. There is no route that
   * reads it back, because after this response it exists nowhere but the
   * operator's screen.
   */
  readonly temporaryPassword: string;
}

export interface WorkspaceSummary {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly status: string;
  readonly ownerEmail: string | null;
  readonly ownerName: string | null;
  readonly userCount: number;
  readonly channelCount: number;
  readonly conversationCount: number;
  readonly lastMessageAt: Date | null;
  readonly createdAt: Date;
}

/**
 * The alphabet a first password is drawn from.
 *
 * No 0/O, no 1/l/I. This password gets read aloud down a phone line or typed
 * from a WhatsApp message by somebody who has never seen the product, and a
 * character they mistype is a support call on day one.
 */
const PASSWORD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

/** Four groups of four. ~91 bits, and still readable in one glance. */
const PASSWORD_GROUPS = 4;
const PASSWORD_GROUP_SIZE = 4;

@Injectable()
export class CustomersService {
  private readonly logger = new Logger(CustomersService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly hash: HashService,
    private readonly audit: AuditService,
  ) {}

  /** Every workspace on the platform, with enough to see whether it is used. */
  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    const rows = await this.db.system('platform workspace register', async (tx) =>
      tx.execute<{
        id: string;
        name: string;
        slug: string;
        status: string;
        owner_email: string | null;
        owner_name: string | null;
        user_count: string;
        channel_count: string;
        conversation_count: string;
        last_message_at: string | Date | null;
        created_at: string | Date;
      }>(sql`SELECT * FROM app_list_workspaces()`),
    );

    return rows.rows.map((row) => ({
      id: row.id,
      name: row.name,
      slug: row.slug,
      status: row.status,
      ownerEmail: row.owner_email,
      ownerName: row.owner_name,
      // count(*) is bigint, which the driver hands back as a string.
      userCount: Number(row.user_count),
      channelCount: Number(row.channel_count),
      conversationCount: Number(row.conversation_count),
      lastMessageAt: asDate(row.last_message_at),
      createdAt: asDate(row.created_at) ?? new Date(),
    }));
  }

  /**
   * Create a customer's workspace and its first owner.
   *
   * The slug is derived from the name rather than asked for: it appears in
   * no URL a customer sees, and one fewer field is one fewer thing for an
   * operator to get wrong while a client waits on the phone.
   */
  async provision(ctx: TenantContext, input: ProvisionInput): Promise<ProvisionedWorkspace> {
    const name = input.name.trim();
    const ownerName = input.ownerName.trim();
    const ownerEmail = input.ownerEmail.trim().toLowerCase();

    if (name.length < 2) {
      throw validationFailed('Give the business a name', { field: 'name' });
    }
    if (ownerName.length < 2) {
      throw validationFailed("Give the owner's name", { field: 'ownerName' });
    }
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(ownerEmail)) {
      throw validationFailed('That does not look like an email address', { field: 'ownerEmail' });
    }

    const slug = await this.freeSlug(slugify(name));
    const temporaryPassword = generatePassword();
    const passwordHash = await this.hash.hashPassword(temporaryPassword);

    const provisioned = await this.db.system('provision workspace', async (tx) => {
      const result = await tx.execute<{ workspace_id: string; owner_id: string }>(
        sql`SELECT * FROM app_provision_workspace(
              ${name}, ${slug}, ${ownerEmail}, ${ownerName}, ${passwordHash})`,
      );
      return result.rows[0];
    });

    if (!provisioned) {
      throw conflict('The workspace could not be created');
    }

    // Recorded against InfluCon's own workspace, by the operator who did it.
    // The new customer's audit log stays empty until they do something.
    await this.db.tenant(async (tx) => {
      await this.audit.record(tx, ctx, {
        action: 'workspace.provisioned',
        targetType: 'workspace',
        targetId: provisioned.workspace_id,
        newValue: { name, slug, ownerEmail },
      });
    });

    this.logger.log({ workspaceId: provisioned.workspace_id, slug }, 'Workspace provisioned');

    return {
      workspaceId: provisioned.workspace_id,
      slug,
      ownerEmail,
      temporaryPassword,
    };
  }

  /**
   * Issue a new password for a workspace's owner.
   *
   * There is no password-reset email in this system yet, so without this an
   * owner locked out of their account has no way back in that does not
   * involve a developer. Every live session of theirs is ended in the same
   * transaction.
   */
  async resetOwnerPassword(
    ctx: TenantContext,
    workspaceId: string,
    ownerEmail: string,
  ): Promise<{ temporaryPassword: string }> {
    const email = ownerEmail.trim().toLowerCase();
    const temporaryPassword = generatePassword();
    const passwordHash = await this.hash.hashPassword(temporaryPassword);

    const changed = await this.db.system('reset owner password', async (tx) => {
      const result = await tx.execute<{ app_reset_owner_password: boolean }>(
        sql`SELECT app_reset_owner_password(${workspaceId}::uuid, ${email}, ${passwordHash})`,
      );
      return result.rows[0]?.app_reset_owner_password === true;
    });

    if (!changed) {
      // Says nothing about which half was wrong. An operator who has the
      // workspace in front of them knows the email; anybody guessing learns
      // neither whether the workspace exists nor whether the address does.
      throw validationFailed('No active owner with that address in that workspace');
    }

    await this.db.tenant(async (tx) => {
      await this.audit.record(tx, ctx, {
        action: 'workspace.owner_password_reset',
        targetType: 'workspace',
        targetId: workspaceId,
        newValue: { ownerEmail: email },
      });
    });

    this.logger.warn({ workspaceId }, 'Owner password reset by an InfluCon operator');

    return { temporaryPassword };
  }

  /**
   * Suspend a customer, let them back in, or close the account.
   *
   * Not a delete. A suspended workspace keeps its transcript, its channels
   * and its people; it simply cannot be signed into, and reactivating
   * restores it exactly. Deleting a business because an invoice is late
   * would destroy the record of conversations their customers had with
   * them, which is theirs and not ours to throw away.
   */
  async setStatus(
    ctx: TenantContext,
    workspaceId: string,
    status: 'active' | 'suspended' | 'closed',
  ): Promise<void> {
    const changed = await this.db.system('set workspace status', async (tx) => {
      const result = await tx.execute<{ app_set_workspace_status: boolean }>(
        sql`SELECT app_set_workspace_status(${workspaceId}::uuid, ${status}::workspace_status)`,
      );
      return result.rows[0]?.app_set_workspace_status === true;
    });

    if (!changed) {
      throw validationFailed('No such business');
    }

    await this.db.tenant(async (tx) => {
      await this.audit.record(tx, ctx, {
        action: 'workspace.status_changed',
        targetType: 'workspace',
        targetId: workspaceId,
        newValue: { status },
      });
    });

    this.logger.warn({ workspaceId, status }, 'Workspace status changed from the console');
  }

  // --- Helpers ---------------------------------------------------------------

  /**
   * A slug nobody holds yet.
   *
   * The unique constraint is the real guarantee; this only exists so that
   * "Sharma Salon" twice gives a clear second slug instead of a 409 an
   * operator cannot act on.
   */
  private async freeSlug(base: string): Promise<string> {
    const taken = await this.db.system('check workspace slug', async (tx) => {
      const result = await tx.execute<{ slug: string }>(
        sql`SELECT slug FROM app_list_workspaces()
             WHERE slug = ${base} OR slug LIKE ${`${base}-%`}`,
      );
      return new Set(result.rows.map((row) => row.slug));
    });

    if (!taken.has(base)) return base;

    for (let suffix = 2; suffix < 100; suffix += 1) {
      const candidate = `${base}-${suffix}`;
      if (!taken.has(candidate)) return candidate;
    }

    throw conflict('Too many businesses with that name — give this one a distinct name');
  }
}

/**
 * A URL-safe, readable slug.
 *
 * Non-Latin names collapse to nothing here — "सलोन" has no ASCII to keep — so
 * a random stem is used rather than an empty slug or a rejected form. The
 * slug is an internal handle, not a name anybody reads.
 */
function slugify(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/g, '');

  return slug.length >= 2 ? slug : `business-${randomInt(100_000, 999_999)}`;
}

/** A first password: four readable groups, from a CSPRNG. */
function generatePassword(): string {
  const groups: string[] = [];

  for (let group = 0; group < PASSWORD_GROUPS; group += 1) {
    let chunk = '';
    for (let index = 0; index < PASSWORD_GROUP_SIZE; index += 1) {
      chunk += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)];
    }
    groups.push(chunk);
  }

  return groups.join('-');
}

/** Raw SQL hands back timestamps as strings, though the types say Date. */
function asDate(value: string | Date | null): Date | null {
  if (value === null) return null;
  return value instanceof Date ? value : new Date(value);
}

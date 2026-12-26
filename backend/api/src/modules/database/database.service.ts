import { Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';

import {
  configureTypeParsers,
  createDatabase,
  createPool,
  withSystem,
  withTenant,
  type Database,
} from '@influcon/db';
import { forbidden, type SystemContext, type TenantContext } from '@influcon/shared';
import { sql } from 'drizzle-orm';
import type pg from 'pg';

import { AppConfigService } from '../config/app-config.service';
import { currentRequestContext, currentRequestId } from '../../common/request-context';

/**
 * The single database entry point.
 *
 * Feature code never receives a raw pool or a bare Drizzle handle. It calls
 * `tenant()` or, rarely and visibly, `system()`. That keeps the row-level
 * security session variable impossible to forget: there is no API here that
 * runs a query without first deciding, explicitly, whose data it is touching.
 */
@Injectable()
export class DatabaseService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(DatabaseService.name);
  private readonly pool: pg.Pool;
  private readonly db: Database;

  constructor(private readonly config: AppConfigService) {
    configureTypeParsers();

    const settings = this.config.database();
    this.pool = createPool({
      connectionString: settings.url,
      max: settings.poolMax,
      ssl: settings.ssl,
      applicationName: 'influcon-api',
    });

    // An idle-client error (server restart, network blip) must not take the
    // process down; the pool replaces the connection on the next acquire.
    this.pool.on('error', (error: Error) => {
      this.logger.error({ err: error }, 'Idle database client error');
    });

    this.db = createDatabase(this.pool);
  }

  /**
   * Refuse to serve traffic if the application is connected with a role that
   * can see past row-level security.
   *
   * A misconfigured connection string pointing at `postgres` would make every
   * isolation policy in the schema decorative, and nothing else in the system
   * would notice. Better to fail at boot, loudly.
   */
  async onModuleInit(): Promise<void> {
    const { rows } = await this.pool.query<{
      role: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(
      'SELECT current_user AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );

    const role = rows[0];
    if (!role) {
      throw new Error('Could not determine the database role in use');
    }
    if (role.rolsuper || role.rolbypassrls) {
      throw new Error(
        `Refusing to start: the API is connected as "${role.role}", which can bypass ` +
          'row-level security. Use the unprivileged influcon_app role.',
      );
    }

    this.logger.log(`Database connected as "${role.role}" (RLS enforced)`);
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }

  /**
   * Run work scoped to one workspace.
   *
   * With no argument it builds the context from the current request, which is
   * the normal path. Passing an explicit context is for background jobs,
   * where there is no request to read from.
   */
  async tenant<T>(work: (tx: Database) => Promise<T>, explicit?: TenantContext): Promise<T> {
    const ctx = explicit ?? this.contextFromRequest();
    return withTenant(this.db, ctx, work);
  }

  /**
   * Run work with no workspace scope.
   *
   * Legitimate uses are few: the webhook idempotency ledger before the
   * payload is routed, scheduler sweeps, and health checks. `reason` is
   * required and logged so these call sites stay few and reviewable.
   */
  async system<T>(reason: string, work: (tx: Database) => Promise<T>): Promise<T> {
    const ctx: SystemContext = {
      scope: 'system',
      reason,
      requestId: currentRequestId(),
    };
    this.logger.debug({ reason }, 'Running unscoped database work');
    return withSystem(this.db, ctx, work);
  }

  /** Liveness probe for /health. Cheap, and it touches a real connection. */
  async ping(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch (error) {
      this.logger.error({ err: error }, 'Database ping failed');
      return false;
    }
  }

  /** Raw access for the health module's pool statistics. Not for queries. */
  get poolStats(): { total: number; idle: number; waiting: number } {
    return {
      total: this.pool.totalCount,
      idle: this.pool.idleCount,
      waiting: this.pool.waitingCount,
    };
  }

  private contextFromRequest(): TenantContext {
    const ctx = currentRequestContext();

    if (!ctx?.workspaceId || !ctx.role) {
      // Reaching here means a handler tried to read tenant data without an
      // authenticated workspace. Denying is correct: the alternative is a
      // query that quietly runs with no scope.
      throw forbidden('No workspace scope on the current request', {
        requestId: ctx?.requestId,
      });
    }

    return {
      workspaceId: ctx.workspaceId,
      userId: ctx.userId,
      role: ctx.role,
      hasSupportGrant: ctx.hasSupportGrant,
      requestId: ctx.requestId,
    };
  }
}

export { sql };

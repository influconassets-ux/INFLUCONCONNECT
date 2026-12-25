import { envSchema, type Env } from './env.schema.js';

let cached: Env | undefined;

/**
 * Human-readable report of everything wrong with the environment.
 *
 * Deliberately prints variable names and reasons but never values, so the
 * output is safe to paste into a ticket or a CI log.
 */
function formatIssues(error: { issues: { path: PropertyKey[]; message: string }[] }): string {
  const lines = error.issues.map((issue) => {
    const name = issue.path.length > 0 ? issue.path.join('.') : '(root)';
    return `  • ${name}: ${issue.message}`;
  });
  return ['Invalid environment configuration:', ...lines].join('\n');
}

/**
 * Parse and cache the environment.
 *
 * Call this once, as early as possible in the process lifetime — before any
 * server starts listening and before any connection pool opens. A service that
 * discovers a bad secret after accepting its first request has already failed.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  if (cached) return cached;

  const result = envSchema.safeParse(source);
  if (!result.success) {
    // Thrown, not logged-and-exited, so tests can assert on it and so the
    // caller controls the exit path.
    throw new Error(formatIssues(result.error));
  }

  cached = Object.freeze(result.data);
  return cached;
}

/** Reset the cache. Test-only; never call this from application code. */
export function resetEnvCache(): void {
  cached = undefined;
}

/**
 * The validated environment.
 *
 * Prefer injecting the typed config through Nest's DI over importing this
 * directly in feature code; it exists for bootstrap paths and scripts that run
 * outside the container.
 */
export function env(): Env {
  return loadEnv();
}

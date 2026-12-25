export {
  ROLES,
  PERMISSIONS,
  can,
  decide,
  permissionsFor,
  isRole,
  type Role,
  type Permission,
  type AccessContext,
  type AccessDecision,
} from './rbac.js';

export {
  AppError,
  isAppError,
  unauthenticated,
  forbidden,
  notFound,
  conflict,
  validationFailed,
  dependencyUnavailable,
  type ErrorCode,
  type AppErrorOptions,
} from './errors.js';

export {
  uuidSchema,
  isTenantContext,
  assertValidTenantContext,
  type TenantContext,
  type SystemContext,
  type ExecutionContext,
} from './tenant.js';

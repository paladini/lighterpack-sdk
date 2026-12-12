export class LighterPackAuthError extends Error {
  constructor(message = 'Invalid LighterPack username and/or password.') {
    super(message);
    this.name = 'LighterPackAuthError';
  }
}

/**
 * The session cookie was rejected. LighterPack keeps ONE session per account:
 * signing in anywhere else (e.g. on the website) invalidates every other one.
 * The client re-authenticates automatically when it has a password; this only
 * surfaces when it can't (session-token-only clients) or re-auth also fails.
 */
export class SessionExpiredError extends LighterPackAuthError {
  constructor(message = 'LighterPack session expired or was replaced by a newer sign-in. Sign in again.') {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

export class SyncConflictError extends Error {
  constructor(message = 'LighterPack library changed elsewhere while saving; retry the operation.') {
    super(message);
    this.name = 'SyncConflictError';
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export class NotFoundError extends Error {
  constructor(entity: string, id: number | string) {
    super(`${entity} ${id} was not found.`);
    this.name = 'NotFoundError';
  }
}

export class ApiError extends Error {
  status: number;
  body?: unknown;

  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

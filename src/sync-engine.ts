import { ApiError, LighterPackAuthError, SessionExpiredError, SyncConflictError } from './errors.js';
import type { Library } from './types.js';

/** The subset of LighterPackHttpClient the engine depends on — kept narrow so tests can mock it directly. */
export interface LighterPackHttpClientPort {
  signIn(input: { username: string; password: string }): Promise<{ username: string; library: string; syncToken: number }>;
  /** Cookie-only library fetch that doesn't create a new session. Optional so minimal mocks keep working. */
  resume?(): Promise<{ username: string; library: string; syncToken: number }>;
  /** Whether a session cookie is currently held. */
  hasSession?(): boolean;
  saveLibrary(input: { syncToken: number; data: string }): Promise<{ syncToken: number }>;
  uploadImage(input: { buffer: Buffer; filename: string; mimeType: string }): Promise<{ imageUrl: string }>;
  generateExternalId(): Promise<{ externalId: string }>;
}

export interface SyncEngineOptions {
  client: LighterPackHttpClientPort;
  /** Needed for password sign-in / automatic re-authentication. Optional when the client holds a session token. */
  username?: string;
  password?: string;
}

function isStaleSyncTokenError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 400 && /out of date/i.test(err.message);
}

/**
 * The single choke point every read/write operation goes through. LighterPack
 * has no granular CRUD API — the whole library is one JSON blob guarded by
 * optimistic concurrency (sync_token) — so this engine owns the
 * fetch-mutate-save cycle once instead of every method reimplementing it.
 *
 * Session handling: LighterPack keeps ONE session per account, and a password
 * sign-in kills every other session (the user's browser included). So the
 * engine signs in with the password only when it has to — first load without a
 * session token, or after the server rejected the cookie — and otherwise
 * refreshes through the existing session.
 */
export class SyncEngine {
  private readonly client: LighterPackHttpClientPort;
  private readonly username: string | undefined;
  private readonly password: string | undefined;

  private library: Library | null = null;
  private syncToken: number | null = null;

  /** Serializes every mutate()/refresh() call so concurrent calls can't race on sync_token. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Dedups concurrent first-load calls so parallel reads don't each trigger their own signIn(). */
  private loadingPromise: Promise<void> | null = null;

  constructor(options: SyncEngineOptions) {
    this.client = options.client;
    this.username = options.username;
    this.password = options.password;
  }

  async ensureLoaded(): Promise<void> {
    if (this.library !== null) return;
    if (!this.loadingPromise) {
      this.loadingPromise = this.loadFresh().finally(() => {
        this.loadingPromise = null;
      });
    }
    await this.loadingPromise;
  }

  /** Re-fetches the library from the server, discarding the local cache. Queued like a mutation. */
  refresh(): Promise<void> {
    return this.enqueue(() => this.loadFresh());
  }

  /** Uploads an image and returns its hosted URL. Not part of the library blob, so it bypasses the mutate queue. */
  async uploadImage(input: { buffer: Buffer; filename: string; mimeType: string }): Promise<string> {
    const { imageUrl } = await this.withSession(() => this.client.uploadImage(input));
    return imageUrl;
  }

  /** Mints a public share-link slug. Caller is responsible for writing it onto a List's externalId via mutate(). */
  async mintShareSlug(): Promise<string> {
    const { externalId } = await this.withSession(() => this.client.generateExternalId());
    return externalId;
  }

  private canSignIn(): boolean {
    return Boolean(this.username && this.password);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Runs a non-library call, re-authenticating once if the session was replaced in the meantime. */
  private async withSession<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensureLoaded();
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof SessionExpiredError) || !this.canSignIn()) throw err;
      await this.enqueue(() => this.loadFresh());
      return fn();
    }
  }

  private async loadFresh(): Promise<void> {
    let result: { library: string; syncToken: number };
    if (this.client.resume && this.client.hasSession?.()) {
      try {
        result = await this.client.resume();
      } catch (err) {
        if (!(err instanceof SessionExpiredError) || !this.canSignIn()) throw err;
        result = await this.signInWithPassword();
      }
    } else {
      result = await this.signInWithPassword();
    }
    this.library = JSON.parse(result.library) as Library;
    this.syncToken = result.syncToken;
  }

  private signInWithPassword() {
    if (!this.canSignIn()) {
      throw new LighterPackAuthError('No LighterPack credentials: provide username and password, or a valid sessionToken.');
    }
    return this.client.signIn({ username: this.username!, password: this.password! });
  }

  /** Read-only access: loads on first use, then serves the cached library with no network round-trip. */
  async read<T>(fn: (library: Library) => T): Promise<T> {
    await this.ensureLoaded();
    return fn(this.library!);
  }

  /**
   * Runs `fn` against a private clone of the library and persists the result.
   * `fn` may mutate its `library` argument in place and/or return a value.
   * On a stale sync_token conflict or an expired session, reloads once and
   * re-runs `fn` from scratch against fresh state; a second failure surfaces
   * (a repeated conflict as SyncConflictError).
   */
  mutate<T>(fn: (library: Library) => T): Promise<T> {
    return this.enqueue(() => this.runMutation(fn));
  }

  private async runMutation<T>(fn: (library: Library) => T, attempt = 0): Promise<T> {
    await this.ensureLoaded();
    const draft = structuredClone(this.library!);
    // Business-rule errors (NotFoundError/ValidationError) throw here, before
    // any network call — no partial save, nothing to retry.
    const result = fn(draft);

    try {
      const { syncToken } = await this.client.saveLibrary({ syncToken: this.syncToken!, data: JSON.stringify(draft) });
      // Commit only after a successful save, so a failed attempt never
      // leaves `this.library` reflecting a mutation that was never persisted.
      this.library = draft;
      this.syncToken = syncToken;
      return result;
    } catch (err) {
      const stale = isStaleSyncTokenError(err);
      const expired = err instanceof SessionExpiredError && this.canSignIn();
      if ((stale || expired) && attempt === 0) {
        await this.loadFresh();
        return this.runMutation(fn, attempt + 1);
      }
      if (stale) {
        throw new SyncConflictError(`LighterPack library changed elsewhere while saving, even after retrying once: ${(err as Error).message}`);
      }
      throw err;
    }
  }
}

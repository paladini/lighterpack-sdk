import { ApiError, LighterPackAuthError, SessionExpiredError } from './errors.js';

export interface LighterPackHttpClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /**
   * Reuse an existing `lp` session cookie value (e.g. copied from a browser
   * where you're already signed in) instead of signing in with a password.
   * Unlike a password sign-in, this does NOT invalidate other sessions.
   */
  sessionToken?: string;
  /** Sent as the User-Agent header so LighterPack's operator can identify the traffic. */
  userAgent?: string;
  /** Per-request timeout. @default 30000 */
  timeoutMs?: number;
  /** Retries for transient failures (network errors, 429, 502-504) on requests that are safe to repeat. @default 2 */
  maxRetries?: number;
  /** Base delay for exponential backoff between retries. @default 500 */
  retryBaseDelayMs?: number;
}

export interface SignInResult {
  username: string;
  /** Raw JSON string as returned by the server — caller parses it. */
  library: string;
  syncToken: number;
}

interface ApiErrorBody {
  message?: string;
  errors?: { field?: string; message: string }[];
}

interface RequestOptions {
  method?: 'GET' | 'POST';
  json?: unknown;
  form?: FormData;
  /** Send the session cookie; a 401/404 then means the session is dead (SessionExpiredError). */
  authenticated?: boolean;
  /**
   * Which failures may be retried. `all`: network errors, timeouts, 429, 502, 503, 504 — only for
   * requests with no side effects (or idempotent ones). `unapplied`: only 429/503, statuses where
   * the server provably did not apply the request — for writes like saveLibrary.
   */
  retry?: 'all' | 'unapplied' | 'none';
}

const AUTH_FAILURE_STATUSES = new Set([401, 404]);
const RETRY_ALL_STATUSES = new Set([429, 502, 503, 504]);
const RETRY_UNAPPLIED_STATUSES = new Set([429, 503]);
const MAX_RETRY_AFTER_MS = 30_000;

export const DEFAULT_USER_AGENT = 'lighterpack-sdk (+https://github.com/paladini/lighterpack-sdk)';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Thin wrapper over LighterPack's raw HTTP endpoints. Most consumers want {@link LighterPackClient} instead. */
export class LighterPackHttpClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private cookie: string | null;
  private username: string | null = null;

  constructor(options: LighterPackHttpClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? 'https://lighterpack.com').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.cookie = options.sessionToken?.trim() || null;
    this.userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 500;
  }

  isAuthenticated(): boolean {
    return this.cookie !== null && this.username !== null;
  }

  /** True when a session cookie is held, even before it's been validated by resume(). */
  hasSession(): boolean {
    return this.cookie !== null;
  }

  getUsername(): string | null {
    return this.username;
  }

  /** The current `lp` session cookie value, so callers can persist and reuse it (see `sessionToken`). */
  getSessionToken(): string | null {
    return this.cookie;
  }

  async register(input: { username: string; email: string; password: string }): Promise<SignInResult> {
    const res = await this.request('/register', { json: input, retry: 'none' });
    return this.handleSignInLikeResponse(res);
  }

  /**
   * Password sign-in. NOTE: LighterPack keeps a single session per account, so this
   * invalidates every other session (including the user's browser). Prefer resume()
   * whenever a session cookie is already held.
   */
  async signIn(input: { username: string; password: string }): Promise<SignInResult> {
    const res = await this.request('/signin', { json: input, retry: 'all' });
    return this.handleSignInLikeResponse(res);
  }

  /**
   * Re-fetches the library using the held session cookie only — no password, no new
   * session, so other sessions stay signed in. Throws SessionExpiredError if the
   * cookie is no longer valid.
   */
  async resume(): Promise<SignInResult> {
    if (!this.cookie) throw new SessionExpiredError('No LighterPack session to resume — sign in first.');
    const res = await this.request('/signin', { json: {}, authenticated: true, retry: 'all' });
    return this.handleSignInLikeResponse(res);
  }

  /** Ends the session server-side and forgets the cookie. */
  async signOut(): Promise<void> {
    if (this.cookie) {
      try {
        await this.request('/signout', { json: {}, authenticated: true, retry: 'none' });
      } catch (err) {
        if (!(err instanceof SessionExpiredError)) throw err;
      }
    }
    this.cookie = null;
    this.username = null;
  }

  async saveLibrary(input: { syncToken: number; data: string }): Promise<{ syncToken: number }> {
    this.assertAuthenticated();
    const res = await this.request('/saveLibrary', {
      json: { sync_token: input.syncToken, username: this.username, data: input.data },
      authenticated: true,
      retry: 'unapplied',
    });
    const body = await this.parseJsonOrThrow(res, true);
    return { syncToken: body.sync_token as number };
  }

  async uploadImage(input: { buffer: Buffer; filename: string; mimeType: string }): Promise<{ imageUrl: string }> {
    this.assertAuthenticated();
    const form = new FormData();
    form.set('image', new Blob([new Uint8Array(input.buffer)], { type: input.mimeType }), input.filename);
    const res = await this.request('/imageUpload', { form, authenticated: true, retry: 'unapplied' });
    const body = await this.parseJsonOrThrow(res, true);
    return { imageUrl: body.imageUrl as string };
  }

  async generateExternalId(): Promise<{ externalId: string }> {
    this.assertAuthenticated();
    const res = await this.request('/externalId', { json: {}, authenticated: true, retry: 'unapplied' });
    const body = await this.parseJsonOrThrow(res, true);
    return { externalId: body.externalId as string };
  }

  /** Public, unauthenticated CSV export of a shared list (`/csv/<externalId>`), exactly as lighterpack.com serves it. */
  async fetchSharedListCsv(externalId: string): Promise<string> {
    const res = await this.request(`/csv/${encodeURIComponent(externalId)}`, { method: 'GET', retry: 'all' });
    const text = await res.text();
    if (!res.ok) {
      throw new ApiError(text.trim() || `LighterPack request failed with status ${res.status}.`, res.status, text);
    }
    return text;
  }

  private assertAuthenticated(): void {
    if (!this.isAuthenticated()) {
      throw new LighterPackAuthError('Not signed in to LighterPack yet — call signIn() first.');
    }
  }

  private async handleSignInLikeResponse(res: Response): Promise<SignInResult> {
    this.captureCookie(res);
    const body = await this.parseJsonOrThrow(res, false);
    this.username = body.username as string;
    return {
      username: body.username as string,
      library: body.library as string,
      syncToken: body.sync_token as number,
    };
  }

  private captureCookie(res: Response): void {
    const setCookieHeaders = res.headers.getSetCookie();
    for (const header of setCookieHeaders) {
      const match = /^lp=([^;]*)/.exec(header);
      if (match) this.cookie = match[1] ? match[1] : null;
    }
  }

  private async request(path: string, opts: RequestOptions): Promise<Response> {
    const headers: Record<string, string> = { 'User-Agent': this.userAgent, Accept: 'application/json' };
    if (opts.authenticated) {
      if (!this.cookie) throw new LighterPackAuthError('Not signed in to LighterPack yet — call signIn() first.');
      headers.Cookie = `lp=${this.cookie}`;
    }

    let body: string | FormData | undefined;
    if (opts.form) {
      body = opts.form;
    } else if (opts.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.json);
    }

    const retryMode = opts.retry ?? 'none';
    for (let attempt = 0; ; attempt += 1) {
      const canRetry = attempt < this.maxRetries && retryMode !== 'none';
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}${path}`, {
          method: opts.method ?? 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        // A network error or timeout means we can't know whether a write landed, so only `all` retries it.
        if (canRetry && retryMode === 'all') {
          await sleep(this.backoff(attempt));
          continue;
        }
        if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
          throw new ApiError(`LighterPack did not respond within ${this.timeoutMs}ms.`, 0);
        }
        throw new ApiError(`Could not reach LighterPack: ${err instanceof Error ? err.message : String(err)}`, 0);
      }

      const retryable = retryMode === 'all' ? RETRY_ALL_STATUSES : RETRY_UNAPPLIED_STATUSES;
      if (canRetry && retryable.has(res.status)) {
        await res.body?.cancel().catch(() => undefined);
        await sleep(this.retryAfterMs(res) ?? this.backoff(attempt));
        continue;
      }

      if (opts.authenticated && AUTH_FAILURE_STATUSES.has(res.status)) {
        const message = (await this.readErrorMessage(res)) ?? undefined;
        this.cookie = null;
        this.username = null;
        throw new SessionExpiredError(message ? `LighterPack session expired: ${message}` : undefined);
      }
      return res;
    }
  }

  private backoff(attempt: number): number {
    const base = this.retryBaseDelayMs * 2 ** attempt;
    return base + Math.random() * base * 0.25;
  }

  private retryAfterMs(res: Response): number | null {
    const header = res.headers.get('Retry-After');
    if (!header) return null;
    const seconds = Number(header);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
    return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : null;
  }

  private async readErrorMessage(res: Response): Promise<string | null> {
    const text = await res.text().catch(() => '');
    try {
      const body = JSON.parse(text) as ApiErrorBody;
      return body.message ?? body.errors?.[0]?.message ?? null;
    } catch {
      return text.trim().slice(0, 300) || null;
    }
  }

  private async parseJsonOrThrow(res: Response, authenticated: boolean): Promise<Record<string, unknown>> {
    const text = await res.text().catch(() => '');
    let body: ApiErrorBody | undefined;
    try {
      body = text ? (JSON.parse(text) as ApiErrorBody) : undefined;
    } catch {
      body = undefined;
    }

    if (!res.ok) {
      // Some LighterPack errors are plain text (e.g. "Please refresh this page to upgrade…").
      const plain = body === undefined ? text.trim().slice(0, 300) : '';
      const message = body?.message ?? body?.errors?.[0]?.message ?? (plain || `LighterPack request failed with status ${res.status}.`);
      if (!authenticated && AUTH_FAILURE_STATUSES.has(res.status)) {
        throw new LighterPackAuthError(message);
      }
      throw new ApiError(message, res.status, body ?? text);
    }

    if (body === undefined) {
      throw new ApiError('LighterPack returned an unexpected (non-JSON) response.', res.status, text.slice(0, 300));
    }
    return body as Record<string, unknown>;
  }
}

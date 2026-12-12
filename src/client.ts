import { AccountApi } from './api/account.js';
import { BatchApi } from './api/batch.js';
import { CategoriesApi } from './api/categories.js';
import { ItemsApi } from './api/items.js';
import { ListsApi } from './api/lists.js';
import { parseCsv, parseShareId, type CsvRow } from './csv.js';
import { LighterPackAuthError } from './errors.js';
import { LighterPackHttpClient } from './http-client.js';
import { SyncEngine } from './sync-engine.js';

export interface LighterPackConnectionOptions {
  /** Point at a self-hosted LighterPack instance. @default 'https://lighterpack.com' */
  baseUrl?: string;
  /** Override the fetch implementation (mainly for testing). */
  fetchImpl?: typeof fetch;
  /** User-Agent sent with every request. Set it to identify your app. @default 'lighterpack-sdk (+https://github.com/paladini/lighterpack-sdk)' */
  userAgent?: string;
  /** Per-request timeout in ms. @default 30000 */
  timeoutMs?: number;
  /** Retries for transient failures (network errors, 429, 502-504) on requests that are safe to repeat. @default 2 */
  maxRetries?: number;
}

export interface LighterPackClientOptions extends LighterPackConnectionOptions {
  /** Your LighterPack account username. Required unless `sessionToken` is given. */
  username?: string;
  /** Your LighterPack account password. Required unless `sessionToken` is given. */
  password?: string;
  /**
   * An existing `lp` session cookie value — e.g. from a browser where you're signed in, or from
   * {@link LighterPackClient.getSessionToken} of a previous run. Using it avoids a password sign-in,
   * which on LighterPack logs out every other session (your browser included). With username and
   * password also set, the client falls back to them if the token stops working.
   */
  sessionToken?: string;
}

export interface RegisterInput extends LighterPackConnectionOptions {
  /** 3-32 characters. */
  username: string;
  email: string;
  /** 5-60 characters. */
  password: string;
}

export interface SharedList {
  /** The share code, e.g. `abc123` from `https://lighterpack.com/r/abc123`. */
  id: string;
  url: string;
  rows: CsvRow[];
}

/**
 * A LighterPack API client. Talks to the same HTTP endpoints lighterpack.com's
 * own browser client uses — there's no separate API-key system, so this
 * authenticates with your regular account username/password (or an existing
 * session token).
 *
 * @example
 * ```ts
 * const lp = new LighterPackClient({ username: 'me', password: 'hunter2' });
 * const list = await lp.lists.create({ name: 'Desert trip' });
 * const category = await lp.categories.add(list.listId, { name: 'Shelter' });
 * await lp.items.add(category.categoryId, { name: 'Tent', weight: 850, weightUnit: 'g' });
 * ```
 */
export class LighterPackClient {
  readonly account: AccountApi;
  readonly lists: ListsApi;
  readonly categories: CategoriesApi;
  readonly items: ItemsApi;
  readonly batch: BatchApi;

  private readonly http: LighterPackHttpClient;

  constructor(options: LighterPackClientOptions) {
    const hasPassword = Boolean(options.username && options.password);
    if (!hasPassword && !options.sessionToken) {
      throw new LighterPackAuthError('LighterPackClient needs username and password, or a sessionToken.');
    }
    this.http = LighterPackClient.createHttp(options);
    const engine = new SyncEngine({ client: this.http, username: options.username, password: options.password });

    this.account = new AccountApi(engine);
    this.lists = new ListsApi(engine, this.http);
    this.categories = new CategoriesApi(engine);
    this.items = new ItemsApi(engine);
    this.batch = new BatchApi(engine);
  }

  /** The current session cookie value. Persist it and pass it back as `sessionToken` to skip the password sign-in next time. */
  getSessionToken(): string | null {
    return this.http.getSessionToken();
  }

  /** Ends the session on the server. The client can't be used afterwards unless it has a password to sign in again. */
  signOut(): Promise<void> {
    return this.http.signOut();
  }

  /**
   * Registers a brand new LighterPack account. Not part of the instance API
   * (there's no client yet without credentials) — construct a
   * `new LighterPackClient(...)` with the same credentials afterwards to
   * start using it.
   */
  static async register(input: RegisterInput): Promise<{ username: string }> {
    const httpClient = LighterPackClient.createHttp(input);
    const result = await httpClient.register({ username: input.username, email: input.email, password: input.password });
    return { username: result.username };
  }

  /**
   * Reads a publicly shared list (a `/r/<code>` link or bare code) without signing in,
   * via its public CSV. One request per call — meant for lists a user chose, not bulk
   * scraping (which LighterPack's terms forbid).
   */
  static async fetchSharedList(idOrUrl: string, options: LighterPackConnectionOptions = {}): Promise<SharedList> {
    const id = parseShareId(idOrUrl);
    const httpClient = LighterPackClient.createHttp(options);
    const csv = await httpClient.fetchSharedListCsv(id);
    return { id, url: `${httpClient.baseUrl}/r/${id}`, rows: parseCsv(csv) };
  }

  private static createHttp(options: LighterPackConnectionOptions & { sessionToken?: string }): LighterPackHttpClient {
    return new LighterPackHttpClient({
      baseUrl: options.baseUrl,
      fetchImpl: options.fetchImpl,
      userAgent: options.userAgent,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
      sessionToken: options.sessionToken,
    });
  }
}

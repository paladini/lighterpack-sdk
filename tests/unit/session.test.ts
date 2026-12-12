import { beforeEach, describe, expect, it } from 'vitest';
import { LighterPackClient } from '../../src/client.js';
import { ApiError, LighterPackAuthError, SessionExpiredError } from '../../src/errors.js';
import { LighterPackHttpClient } from '../../src/http-client.js';
import { createEmptyLibrary } from '../../src/mutations.js';
import type { Library } from '../../src/types.js';

/**
 * Models the real server's session rules (verified live, server/auth.js):
 * ONE token per account — a password sign-in replaces it, killing other
 * sessions; a cookie-only POST /signin returns the library without minting a
 * new session; a dead cookie gets 404 "Please log in again.".
 */
function createServer() {
  const username = 'tester';
  const password = 'hunter2';
  let library: Library = createEmptyLibrary();
  let syncToken = 0;
  let token: string | null = null;
  let tokenCounter = 0;
  const state = {
    passwordSignIns: 0,
    cookieSignIns: 0,
    userAgents: new Set<string>(),
    failNext: [] as number[],
    sharedCsv: new Map<string, string>(),
    killSession() {
      token = `browser-${(tokenCounter += 1)}`;
      return token;
    },
    get library() {
      return library;
    },
  };

  const json = (body: unknown, status = 200, setCookie?: string) => {
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (setCookie) headers.set('Set-Cookie', setCookie);
    return new Response(JSON.stringify(body), { status, headers });
  };

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers as Record<string, string> | undefined);
    state.userAgents.add(headers.get('User-Agent') ?? '');
    const forced = state.failNext.shift();
    if (forced) return json({ message: 'temporarily unavailable' }, forced);

    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const cookie = headers.get('Cookie')?.replace(/^lp=/, '');

    if (url.pathname.startsWith('/csv/')) {
      const csv = state.sharedCsv.get(url.pathname.slice(5));
      return csv ? new Response(csv, { headers: { 'Content-Type': 'text/csv' } }) : new Response('Invalid list specified.', { status: 400 });
    }

    const authenticate = (): boolean | Response => {
      if (body.username && body.password) {
        if (body.username !== username || body.password !== password) return json({ message: 'Invalid username and/or password.' }, 404);
        token = `session-${(tokenCounter += 1)}`;
        state.passwordSignIns += 1;
        return true;
      }
      if (!cookie) return json({ message: 'Please log in.' }, 401);
      if (cookie !== token) return json({ message: 'Please log in again.' }, 404);
      return false;
    };

    const auth = authenticate();
    if (auth instanceof Response) return auth;
    const setCookie = auth ? `lp=${token}; Path=/; HttpOnly` : undefined;

    switch (url.pathname) {
      case '/signin':
        if (!auth) state.cookieSignIns += 1;
        return json({ username, library: JSON.stringify(library), sync_token: syncToken }, 200, setCookie);
      case '/saveLibrary':
        if (body.sync_token !== syncToken) return json({ message: 'Your list is out of date - please refresh your browser.' }, 400);
        library = JSON.parse(body.data as string) as Library;
        syncToken += 1;
        return json({ message: 'success', sync_token: syncToken });
      case '/externalId':
        return json({ externalId: `share${tokenCounter}` });
      case '/signout':
        token = null;
        return json({ message: 'success' });
      default:
        return json({ message: 'not found' }, 500);
    }
  };

  return { fetchImpl, state, getToken: () => token };
}

const fast = { retryBaseDelayMs: 1 } as const;

describe('session handling', () => {
  let server: ReturnType<typeof createServer>;

  beforeEach(() => {
    server = createServer();
  });

  it('refresh() reuses the session instead of signing in again (which would log the user out elsewhere)', async () => {
    const lp = new LighterPackClient({ username: 'tester', password: 'hunter2', fetchImpl: server.fetchImpl });
    await lp.lists.list();
    await lp.account.refresh();
    await lp.account.refresh();
    expect(server.state.passwordSignIns).toBe(1);
    expect(server.state.cookieSignIns).toBe(2);
  });

  it('recovers transparently when the session was replaced (e.g. the user signed in on the website)', async () => {
    const lp = new LighterPackClient({ username: 'tester', password: 'hunter2', fetchImpl: server.fetchImpl });
    await lp.lists.list();
    server.state.killSession();

    const created = await lp.lists.create({ name: 'After browser login' });
    expect(created.name).toBe('After browser login');
    expect(server.state.library.lists.some((l) => l.name === 'After browser login')).toBe(true);
    expect(server.state.passwordSignIns).toBe(2);
  });

  it('recovers on refresh() too', async () => {
    const lp = new LighterPackClient({ username: 'tester', password: 'hunter2', fetchImpl: server.fetchImpl });
    await lp.lists.list();
    server.state.killSession();
    await expect(lp.account.refresh()).resolves.toBeUndefined();
  });

  it('recovers for share-link minting (a non-library call)', async () => {
    const lp = new LighterPackClient({ username: 'tester', password: 'hunter2', fetchImpl: server.fetchImpl });
    const [list] = await lp.lists.list();
    server.state.killSession();
    await expect(lp.lists.generateShareLink(list!.listId)).resolves.toMatch(/^https:\/\/lighterpack\.com\/r\/share\d+$/);
  });

  it('works with only a sessionToken and never signs in with a password', async () => {
    const browserToken = server.state.killSession();
    const lp = new LighterPackClient({ sessionToken: browserToken, fetchImpl: server.fetchImpl });
    await lp.lists.create({ name: 'Via token' });
    expect(server.state.passwordSignIns).toBe(0);
    expect(server.getToken()).toBe(browserToken);
    expect(lp.getSessionToken()).toBe(browserToken);
  });

  it('a token-only client surfaces SessionExpiredError (an auth error) once the token dies', async () => {
    const lp = new LighterPackClient({ sessionToken: server.state.killSession(), fetchImpl: server.fetchImpl });
    await lp.lists.list();
    server.state.killSession();
    const err = await lp.lists.create({ name: 'x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionExpiredError);
    expect(err).toBeInstanceOf(LighterPackAuthError);
  });

  it('a stale sessionToken falls back to the password when one is configured', async () => {
    const lp = new LighterPackClient({ username: 'tester', password: 'hunter2', sessionToken: 'dead', fetchImpl: server.fetchImpl });
    await expect(lp.lists.list()).resolves.toHaveLength(1);
    expect(server.state.passwordSignIns).toBe(1);
  });

  it('requires some credentials', () => {
    expect(() => new LighterPackClient({ fetchImpl: server.fetchImpl })).toThrow(LighterPackAuthError);
  });

  it('signOut() ends the server session', async () => {
    const lp = new LighterPackClient({ username: 'tester', password: 'hunter2', fetchImpl: server.fetchImpl });
    await lp.lists.list();
    await lp.signOut();
    expect(server.getToken()).toBeNull();
    expect(lp.getSessionToken()).toBeNull();
  });

  it('bad credentials stay a plain auth error, not a session error', async () => {
    const lp = new LighterPackClient({ username: 'tester', password: 'nope', fetchImpl: server.fetchImpl });
    const err = await lp.lists.list().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LighterPackAuthError);
    expect(err).not.toBeInstanceOf(SessionExpiredError);
  });
});

describe('HTTP hardening', () => {
  let server: ReturnType<typeof createServer>;

  beforeEach(() => {
    server = createServer();
  });

  it('identifies itself with a User-Agent (default and custom)', async () => {
    await new LighterPackClient({ username: 'tester', password: 'hunter2', fetchImpl: server.fetchImpl }).lists.list();
    await new LighterPackClient({ username: 'tester', password: 'hunter2', fetchImpl: server.fetchImpl, userAgent: 'my-app/1.0' }).lists.list();
    expect([...server.state.userAgents]).toEqual([expect.stringContaining('lighterpack-sdk'), 'my-app/1.0']);
  });

  it('retries a transient 502 on sign-in', async () => {
    const http = new LighterPackHttpClient({ fetchImpl: server.fetchImpl, ...fast });
    server.state.failNext.push(502, 503);
    await expect(http.signIn({ username: 'tester', password: 'hunter2' })).resolves.toMatchObject({ username: 'tester' });
  });

  it('gives up after maxRetries', async () => {
    const http = new LighterPackHttpClient({ fetchImpl: server.fetchImpl, maxRetries: 1, ...fast });
    server.state.failNext.push(503, 503);
    const err = await http.signIn({ username: 'tester', password: 'hunter2' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(503);
  });

  it('does NOT retry a save on 502 (it may have been applied), only on 429/503', async () => {
    const http = new LighterPackHttpClient({ fetchImpl: server.fetchImpl, ...fast });
    await http.signIn({ username: 'tester', password: 'hunter2' });
    server.state.failNext.push(502);
    await expect(http.saveLibrary({ syncToken: 0, data: '{}' })).rejects.toMatchObject({ status: 502 });

    server.state.failNext.push(429, 503);
    await expect(http.saveLibrary({ syncToken: 0, data: '{}' })).resolves.toEqual({ syncToken: 1 });
  });

  it('turns network failures and timeouts into ApiError with status 0', async () => {
    const failing: typeof fetch = async () => {
      throw new TypeError('fetch failed');
    };
    const http = new LighterPackHttpClient({ fetchImpl: failing, maxRetries: 0 });
    await expect(http.signIn({ username: 'a', password: 'b' })).rejects.toMatchObject({ name: 'ApiError', status: 0 });

    const hanging: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
    const slow = new LighterPackHttpClient({ fetchImpl: hanging, maxRetries: 0, timeoutMs: 10 });
    await expect(slow.signIn({ username: 'a', password: 'b' })).rejects.toThrow(/did not respond within 10ms/);
  });

  it('surfaces plain-text error bodies as the message', async () => {
    const textError: typeof fetch = async () => new Response('Please refresh this page to upgrade to the latest version of LighterPack.', { status: 400 });
    const http = new LighterPackHttpClient({ fetchImpl: textError });
    await expect(http.signIn({ username: 'a', password: 'b' })).rejects.toThrow(/Please refresh this page/);
  });
});

describe('sharing and CSV', () => {
  let server: ReturnType<typeof createServer>;

  beforeEach(() => {
    server = createServer();
  });

  it('generateShareLink reuses an existing link and honours baseUrl', async () => {
    const lp = new LighterPackClient({ username: 'tester', password: 'hunter2', fetchImpl: server.fetchImpl, baseUrl: 'https://lp.example.org/' });
    const [list] = await lp.lists.list();
    const first = await lp.lists.generateShareLink(list!.listId);
    const second = await lp.lists.generateShareLink(list!.listId);
    expect(first).toMatch(/^https:\/\/lp\.example\.org\/r\//);
    expect(second).toBe(first);
  });

  it('exportCsv → importCsv round-trips categories, items, flags and prices', async () => {
    const lp = new LighterPackClient({ username: 'tester', password: 'hunter2', fetchImpl: server.fetchImpl });
    const created = await lp.batch.createListWithItems({
      name: 'Source',
      categories: [
        {
          name: 'Shelter, "big"',
          items: [
            { name: 'Tent', weight: 850, price: 199.99, url: 'https://example.com/tent' },
            { name: 'Jacket', weight: 6, weightUnit: 'oz', worn: true, qty: 1 },
          ],
        },
        { name: 'Food', items: [{ name: 'Snacks\nbag', weight: 1.5, weightUnit: 'lb', consumable: true, qty: 3 }] },
      ],
    });

    const csv = await lp.lists.exportCsv(created.listId);
    expect(csv.split('\n')[0]).toBe('Item Name,Category,desc,qty,weight,unit,url,price,worn,consumable');
    expect(csv).toContain('Tent,"Shelter, ""big""",,1,850,gram,https://example.com/tent,199.99,,');

    const imported = await lp.lists.importCsv(csv, { name: 'Copy' });
    expect(imported.name).toBe('Copy');
    expect(imported.categories.map((c) => c.name)).toEqual(['Shelter, "big"', 'Food']);
    const items = imported.categories.flatMap((c) => c.items);
    expect(items.map((i) => i.name)).toEqual(['Tent', 'Jacket', 'Snacks\nbag']);
    expect(items[0]).toMatchObject({ weightGrams: 850, price: 199.99, url: 'https://example.com/tent' });
    expect(items[1]).toMatchObject({ worn: true });
    expect(items[2]).toMatchObject({ consumable: true, qty: 3 });
    expect(imported.totals.weightGrams).toBe(created.totals.weightGrams);
  });

  it('importCsv rejects input with no valid rows', async () => {
    const lp = new LighterPackClient({ username: 'tester', password: 'hunter2', fetchImpl: server.fetchImpl });
    await expect(lp.lists.importCsv('hello,world')).rejects.toThrow(/No importable rows/);
  });

  it('fetchSharedList reads a public list without signing in; importShared copies it', async () => {
    server.state.sharedCsv.set('abc123', 'Item Name,Category,desc,qty,weight,unit,url,price,worn,consumable\nStove,Kitchen,,1,2.5,ounce,,,,\n');

    const shared = await LighterPackClient.fetchSharedList('https://lighterpack.com/r/abc123', { fetchImpl: server.fetchImpl });
    expect(shared).toMatchObject({ id: 'abc123', url: 'https://lighterpack.com/r/abc123' });
    expect(shared.rows[0]).toMatchObject({ name: 'Stove', category: 'Kitchen', weight: 2.5, unit: 'oz' });
    expect(server.state.passwordSignIns).toBe(0);

    const lp = new LighterPackClient({ username: 'tester', password: 'hunter2', fetchImpl: server.fetchImpl });
    const imported = await lp.lists.importShared('abc123');
    expect(imported.name).toBe('Imported abc123');
    expect(imported.categories[0]!.items[0]!.name).toBe('Stove');
  });

  it('fetchSharedList reports an unknown list', async () => {
    await expect(LighterPackClient.fetchSharedList('zzz999', { fetchImpl: server.fetchImpl })).rejects.toThrow(/Invalid list specified/);
    await expect(LighterPackClient.fetchSharedList('not a link!', { fetchImpl: server.fetchImpl })).rejects.toThrow(/not a LighterPack share link/);
  });
});

---
'@paladini/lighterpack': minor
---

Session resilience, HTTP hardening, CSV and public lists.

- **Fix:** refreshing or retrying no longer signs in with the password again. LighterPack keeps one session per account, so every extra password sign-in logged the user out of lighterpack.com in their browser. Refreshes now reuse the session cookie.
- **Fix:** when the session is replaced (e.g. the user signs in on the website), clients with a password re-authenticate once and retry instead of failing with an auth error.
- **Fix:** `lists.generateShareLink()` honours `baseUrl` (self-hosted instances) and reuses a list's existing share link instead of minting a new one each call.
- **New:** `sessionToken` option, `getSessionToken()` and `signOut()` — authenticate without storing a password.
- **New:** `SessionExpiredError` (subclass of `LighterPackAuthError`).
- **New:** requests send a `User-Agent`, time out (`timeoutMs`, default 30s) and retry transient failures with backoff (`maxRetries`); saves only retry where the server provably didn't apply them. Network failures surface as `ApiError` with status 0; plain-text server errors keep their message.
- **New:** `lists.exportCsv()`, `lists.importCsv()`, `lists.importShared()` and `LighterPackClient.fetchSharedList()` — CSV byte-compatible with lighterpack.com's own export.

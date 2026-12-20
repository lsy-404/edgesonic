// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signBytes, type KeyObject } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { CustomFetch } from "openid-client";
import {
  beginOidcAuthorization,
  clearOidcTransactionCookie,
  completeOidcAuthorization,
  OIDC_TRANSACTION_COOKIE,
  OidcFlowError,
  restoreDpopKeyPair,
  validateAuthorizationResponseState,
} from "../../worker/src/utils/oidc";

declare global { type D1Database = unknown; type Env = unknown; }

const ISSUER = "https://identity.example";
const CLIENT_ID = "edgesonic-client";
const CLIENT_SECRET = "unit-test-client-secret";
const APP_ORIGIN = "https://music.example";
const CALLBACK = `${APP_ORIGIN}/edgesonic/auth/sso/callback`;

function makeD1(sqlite: DatabaseSync, beforeIdentityInsert?: () => void): any {
  let identityInsertHook = beforeIdentityInsert;
  function prepare(query: string) {
    const statement = sqlite.prepare(query);
    let values: any[] = [];
    return {
      bind(...next: any[]) { values = next; return this; },
      async first<T = any>(): Promise<T | null> { return (statement.get(...values) ?? null) as T | null; },
      async all<T = any>(): Promise<{ results: T[]; success: true; meta: object }> {
        return { results: statement.all(...values) as T[], success: true, meta: {} };
      },
      async run() {
        if (identityInsertHook && query.includes("INSERT OR IGNORE INTO users")) {
          const hook = identityInsertHook;
          identityInsertHook = undefined;
          hook();
        }
        const result = statement.run(...values);
        return { success: true, meta: { changes: Number(result.changes) } };
      },
    };
  }
  return {
    prepare,
    async batch(statements: Array<{ run(): Promise<unknown> }>) {
      sqlite.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function buildDatabase(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (
      username TEXT PRIMARY KEY,
      master_password TEXT NOT NULL,
      level INTEGER NOT NULL DEFAULT 1,
      enabled INTEGER NOT NULL DEFAULT 1,
      nickname TEXT,
      email TEXT,
      email_verified INTEGER NOT NULL DEFAULT 0,
      activation_status TEXT NOT NULL DEFAULT 'permanent',
      activated_until INTEGER,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX idx_users_email ON users(email) WHERE email IS NOT NULL;
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      auth_source TEXT NOT NULL DEFAULT 'local' CHECK (auth_source IN ('local', 'sso')),
      user_agent TEXT,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
    );
    CREATE TABLE access_authority (subject TEXT PRIMARY KEY, allowed INTEGER NOT NULL, service_identity TEXT, expires_at INTEGER, event_ts INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
    CREATE TABLE oidc_identities (
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      username TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_login_at INTEGER NOT NULL,
      PRIMARY KEY (issuer, subject),
      FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
    );
    CREATE TABLE subsonic_credentials (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      password TEXT NOT NULL,
      expires_at INTEGER
    );
    CREATE TABLE song_masters (id TEXT PRIMARY KEY, cover_r2_key TEXT);
    CREATE TABLE features (key TEXT PRIMARY KEY, value INTEGER NOT NULL, description TEXT);
    CREATE TABLE feature_strings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      description TEXT,
      updated_at INTEGER
    );
    CREATE TABLE user_permissions (
      level INTEGER NOT NULL,
      permission TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      max_rph INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (level, permission)
    );
    INSERT INTO features (key, value) VALUES ('enable_activation', 1);
    INSERT INTO users
      (username, master_password, level, enabled, email, activation_status, created_at, updated_at)
      VALUES ('existing-admin', 'x', 3, 1, 'same@example.com', 'permanent', unixepoch(), unixepoch());
    INSERT INTO oidc_identities (issuer, subject, username, created_at, last_login_at)
      VALUES ('https://identity.example', 'person-123', 'existing-admin', unixepoch(), unixepoch());
  `);
  return sqlite;
}

function environment(sqlite: DatabaseSync, beforeIdentityInsert?: () => void) {
  return {
    DB: makeD1(sqlite, beforeIdentityInsert),
    INSTANCE_ID: "test-instance",
    SSO_MODE: "optional",
    SSO_ISSUER: ISSUER,
    SSO_CLIENT_ID: CLIENT_ID,
    SSO_CLIENT_SECRET: CLIENT_SECRET,
    SSO_PROVIDER_NAME: "Identity",
  } as any;
}

function encodeJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function formEncode(value: string): string {
  return encodeURIComponent(value).replace(/[-_.!~*'()]|%20/g, (part) => part === "%20" ? "+" : `%${part.charCodeAt(0).toString(16).toUpperCase()}`);
}

function signIdToken(payload: Record<string, unknown>, privateKey: KeyObject): string {
  const protectedHeader = encodeJson({ alg: "RS256", kid: "provider-key", typ: "JWT" });
  const encodedPayload = encodeJson(payload);
  const input = `${protectedHeader}.${encodedPayload}`;
  const signature = signBytes("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
  return `${input}.${signature}`;
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

type ClaimOverrides = Partial<Record<"iss" | "aud" | "exp" | "nonce" | "sub", unknown>>;

function provider(options: { claims?: ClaimOverrides; signingKey?: KeyObject; userinfo?: Record<string, unknown> } = {}) {
  const trusted = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const signingKey = options.signingKey || trusted.privateKey;
  const publicJwk = trusted.publicKey.export({ format: "jwk" });
  const calls: string[] = [];
  let expectedNonce = "";
  let expectedChallenge = "";
  let receivedVerifier = "";

  const providerFetch: CustomFetch = async (rawUrl, init) => {
    const url = new URL(rawUrl);
    calls.push(url.pathname);
    if (url.pathname === "/.well-known/openid-configuration") {
      return jsonResponse({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/oauth/authorize`,
        token_endpoint: `${ISSUER}/oauth/token`,
        userinfo_endpoint: `${ISSUER}/oauth/userinfo`,
        jwks_uri: `${ISSUER}/oauth/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/oauth/token") {
      const headers = new Headers(init.headers);
      assert.equal(
        headers.get("Authorization"),
        `Basic ${Buffer.from(`${formEncode(CLIENT_ID)}:${formEncode(CLIENT_SECRET)}`).toString("base64")}`,
      );
      const body = new URLSearchParams(String(init.body || ""));
      assert.equal(body.get("grant_type"), "authorization_code");
      assert.equal(body.get("code"), "provider-code");
      assert.equal(body.get("redirect_uri"), CALLBACK);
      receivedVerifier = body.get("code_verifier") || "";
      const challengeBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(receivedVerifier));
      assert.equal(Buffer.from(challengeBytes).toString("base64url"), expectedChallenge);
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: ISSUER,
        aud: CLIENT_ID,
        sub: "person-123",
        iat: now,
        exp: now + 300,
        nonce: expectedNonce,
        roles: ["administrator"],
        level: 3,
        ...options.claims,
      };
      return jsonResponse({
        access_token: "provider-access-token",
        token_type: "Bearer",
        expires_in: 300,
        id_token: signIdToken(claims, signingKey),
      });
    }
    if (url.pathname === "/oauth/jwks") {
      return jsonResponse({
        keys: [{ ...publicJwk, kid: "provider-key", use: "sig", alg: "RS256" }],
      });
    }
    if (url.pathname === "/oauth/userinfo") {
      assert.equal(new Headers(init.headers).get("Authorization"), "Bearer provider-access-token");
      return jsonResponse({
        sub: typeof options.claims?.sub === "string" ? options.claims.sub : "person-123",
        preferred_username: "remote-person",
        email: "same@example.com",
        roles: ["administrator"],
        ...options.userinfo,
      });
    }
    return jsonResponse({ error: "not_found" }, 404);
  };

  return {
    fetch: providerFetch,
    calls,
    setAuthorizationRequest(url: URL) {
      expectedNonce = url.searchParams.get("nonce") || "";
      expectedChallenge = url.searchParams.get("code_challenge") || "";
    },
    get receivedVerifier() { return receivedVerifier; },
  };
}

function cookiePair(setCookie: string): string {
  return setCookie.split(";", 1)[0];
}

async function begin(currentProvider: ReturnType<typeof provider>, env: ReturnType<typeof environment>) {
  const started = await beginOidcAuthorization(env, `${APP_ORIGIN}/login`, currentProvider.fetch);
  const authorizationUrl = new URL(started.authorizationUrl);
  currentProvider.setAuthorizationRequest(authorizationUrl);
  return { started, authorizationUrl, cookie: cookiePair(started.transactionCookie) };
}

async function complete(
  currentProvider: ReturnType<typeof provider>,
  env: ReturnType<typeof environment>,
  state: string,
  cookie: string,
  callback = CALLBACK,
) {
  await env.DB.prepare("DELETE FROM access_authority").run();
  return completeOidcAuthorization(
    env,
    `${callback}?code=provider-code&state=${encodeURIComponent(state)}`,
    cookie,
    "OIDC integration test",
    currentProvider.fetch,
  );
}

async function expectFailure(run: () => Promise<unknown>, label: string) {
  await assert.rejects(run, undefined, label);
}

async function main() {
  const generatedDpop = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  ) as CryptoKeyPair;
  const restoredDpop = await restoreDpopKeyPair(
    await crypto.subtle.exportKey("jwk", generatedDpop.privateKey),
    await crypto.subtle.exportKey("jwk", generatedDpop.publicKey),
  );
  assert.equal(restoredDpop.privateKey.extractable, false);
  assert.equal(restoredDpop.publicKey.extractable, true);

  assert.doesNotThrow(() => validateAuthorizationResponseState(`${CALLBACK}?response=signed-jarm`, "expected-state"));
  assert.doesNotThrow(() => validateAuthorizationResponseState(`${CALLBACK}?state=expected-state`, "expected-state"));
  assert.throws(
    () => validateAuthorizationResponseState(`${CALLBACK}?state=wrong-state`, "expected-state"),
    (error: unknown) => error instanceof OidcFlowError && error.code === "state_mismatch",
  );
  const sqlite = buildDatabase();
  const env = environment(sqlite);
  const currentProvider = provider();
  const { started, authorizationUrl, cookie } = await begin(currentProvider, env);

  assert.equal(authorizationUrl.origin, "https://identity.example");
  assert.equal(authorizationUrl.pathname, "/oauth/authorize");
  assert.equal(authorizationUrl.searchParams.get("response_type"), "code");
  assert.equal(authorizationUrl.searchParams.get("scope"), "openid profile email offline_access");
  assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authorizationUrl.searchParams.get("redirect_uri"), CALLBACK);
  assert.ok(authorizationUrl.searchParams.get("state"));
  assert.ok(authorizationUrl.searchParams.get("nonce"));
  assert.match(started.transactionCookie, new RegExp(`^${OIDC_TRANSACTION_COOKIE}=`));
  assert.match(started.transactionCookie, /HttpOnly/);
  assert.match(started.transactionCookie, /SameSite=Lax/);
  assert.match(started.transactionCookie, /Secure/);
  assert.doesNotMatch(started.transactionCookie, new RegExp(authorizationUrl.searchParams.get("state") as string));
  assert.doesNotMatch(started.transactionCookie, new RegExp(authorizationUrl.searchParams.get("nonce") as string));

  const result = await complete(
    currentProvider,
    env,
    authorizationUrl.searchParams.get("state") as string,
    cookie,
  );
  assert.equal(result.level, 3, "the mapped local user keeps its existing level");
  assert.equal(result.username, "existing-admin", "OIDC login must use the explicit identity mapping");
  assert.ok(currentProvider.receivedVerifier.length >= 43);
  assert.ok(currentProvider.calls.includes("/oauth/token"));
  assert.ok(currentProvider.calls.includes("/oauth/jwks"));
  assert.ok(currentProvider.calls.includes("/oauth/userinfo"));

  const mapped = sqlite.prepare(
    "SELECT username FROM oidc_identities WHERE issuer = ? AND subject = ?",
  ).get(ISSUER, "person-123") as { username: string };
  assert.equal(mapped.username, result.username);
  assert.equal((sqlite.prepare("SELECT level FROM users WHERE username = 'existing-admin'").get() as { level: number }).level, 3);
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM users WHERE username LIKE 'sso_%'").get() as { count: number }).count, 0);
  assert.equal((sqlite.prepare("SELECT auth_source FROM sessions WHERE token = ?").get(result.sessionToken) as { auth_source: string }).auth_source, "sso");

  const jitSubject = "identity-jit";
  const login = async (subject: string, userinfo?: Record<string, unknown>, target = env) => {
    const current = provider({ claims: { sub: subject }, userinfo });
    const start = await begin(current, target);
    return complete(current, target, start.authorizationUrl.searchParams.get("state") as string, start.cookie);
  };
  const userRow = (username: string) => sqlite.prepare("SELECT * FROM users WHERE username = ?").get(username) as Record<string, any> | undefined;
  const usersBefore = (sqlite.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number }).count;
  await assert.rejects(
    () => login(jitSubject),
    (error: unknown) => error instanceof OidcFlowError && error.code === "identity_not_mapped",
    "an unknown subject is not provisioned without an access authority",
  );

  let accessAllowed = false;
  let accessExpiry: number | null = Math.floor(Date.now() / 1000) + 180;
  let accessIdentity = "user";
  const accessRequests: Record<string, unknown>[] = [];
  env.ACCESS = {
    fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
      accessRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse({
        allowed: accessAllowed,
        expiresAt: accessExpiry,
        serviceIdentity: accessIdentity,
        serviceConfig: {},
      });
    },
  } as unknown as Fetcher;
  await assert.rejects(
    () => login(jitSubject),
    (error: unknown) => error instanceof OidcFlowError && error.code === "service_access_denied",
  );
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number }).count, usersBefore, "a denied subject creates no account");

  accessAllowed = true;
  const provisioned = await login(jitSubject);
  assert.equal(provisioned.username, "remote-person");
  assert.equal(provisioned.level, 1);
  assert.deepEqual(accessRequests.at(-1), { subject: jitSubject });
  const created = userRow("remote-person") as Record<string, any>;
  assert.equal(created.level, 1);
  assert.equal(created.activation_status, "active_until");
  assert.equal(created.activated_until, accessExpiry);
  assert.equal(created.email, null, "an unverified email claim is not stored");
  assert.match(created.master_password, /^!/, "a provisioned account has no usable local password");
  assert.equal(
    (sqlite.prepare("SELECT username FROM oidc_identities WHERE issuer = ? AND subject = ?").get(ISSUER, jitSubject) as { username: string }).username,
    "remote-person",
  );
  assert.equal(provisioned.activation.active, true, "an active Access grant supersedes the local activation gate");
  assert.ok(provisioned.expiresAt <= Math.floor(Date.now() / 1000) + 180, `session ${provisioned.expiresAt}, grant ${accessExpiry}`);
  assert.equal(
    (sqlite.prepare("SELECT expires_at FROM sessions WHERE token = ?").get(provisioned.sessionToken) as { expires_at: number }).expires_at,
    provisioned.expiresAt,
  );

  await login(jitSubject);
  assert.equal(
    (sqlite.prepare("SELECT COUNT(*) AS count FROM oidc_identities WHERE issuer = ? AND subject = ?").get(ISSUER, jitSubject) as { count: number }).count,
    1,
    "provisioning is idempotent",
  );
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number }).count, usersBefore + 1);

  sqlite.prepare("INSERT INTO subsonic_credentials (id, username, password, expires_at) VALUES ('cred-jit', 'remote-person', 'p', NULL)").run();
  accessIdentity = "admin";
  accessExpiry = null;
  const promoted = await login(jitSubject);
  assert.equal(promoted.level, 2, "an admin service identity projects to level 2");
  assert.equal(userRow("remote-person")?.activation_status, "permanent");
  assert.equal(userRow("remote-person")?.activated_until, null);
  assert.equal((sqlite.prepare("SELECT expires_at FROM subsonic_credentials WHERE id = 'cred-jit'").get() as { expires_at: number | null }).expires_at, null);
  assert.ok(promoted.expiresAt > Math.floor(Date.now() / 1000) + 6 * 24 * 60 * 60);
  accessIdentity = "user";
  accessExpiry = Math.floor(Date.now() / 1000) + 3600;
  const demoted = await login(jitSubject);
  assert.equal(demoted.level, 1);
  assert.equal(userRow("remote-person")?.activated_until, accessExpiry);
  assert.equal((sqlite.prepare("SELECT expires_at FROM subsonic_credentials WHERE id = 'cred-jit'").get() as { expires_at: number }).expires_at, accessExpiry);

  const updatedAt = userRow("remote-person")?.updated_at;
  sqlite.prepare("UPDATE users SET updated_at = 1 WHERE username = 'remote-person'").run();
  await login(jitSubject);
  assert.equal(userRow("remote-person")?.updated_at, 1, "an unchanged grant writes nothing");
  assert.ok(typeof updatedAt === "number");

  const collided = await login("identity-collision", { preferred_username: "Remote-Person", email: "same@example.com", email_verified: true });
  assert.notEqual(collided.username, "remote-person", "a taken name never attaches to the existing user");
  assert.match(collided.username, /^remote-person_[0-9a-f]{4}$/);
  assert.match(collided.username, /^[a-z0-9_-]{3,32}$/);
  assert.equal(userRow(collided.username)?.email, null, "an email used by another user is not stored");
  assert.equal(
    (sqlite.prepare("SELECT username FROM oidc_identities WHERE subject = 'identity-collision'").get() as { username: string }).username,
    collided.username,
  );

  const odd = await login("identity-odd", { preferred_username: "A!", email: "odd@example.com", email_verified: true });
  assert.match(odd.username, /^user_[0-9a-f]{4}$/);
  assert.equal(userRow(odd.username)?.email, "odd@example.com", "a verified, unused email is stored");

  const fresh = await login("identity-fresh", { preferred_username: "Fresh-Name" });
  assert.equal(fresh.username, "fresh-name", "the preferred name is lowercased");

  const levelThree = await login("person-123");
  assert.equal(levelThree.level, 3, "a local administrator keeps level 3 under any grant");
  assert.equal(userRow("existing-admin")?.activation_status, "permanent");

  const raceEnv = environment(sqlite, () => {
    sqlite.prepare(
      "INSERT INTO oidc_identities (issuer, subject, username, created_at, last_login_at) VALUES (?, ?, ?, unixepoch(), unixepoch())",
    ).run(ISSUER, "identity-race", "existing-admin");
  });
  raceEnv.ACCESS = env.ACCESS;
  const raceResult = await login("identity-race", undefined, raceEnv);
  assert.equal(raceResult.username, "existing-admin", "a competing persisted mapping must determine the session user");
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM users WHERE username LIKE 'remote-person%'").get() as { count: number }).count, 2, "the lost race creates no account");

  const second = await begin(currentProvider, env);
  const repeated = await complete(currentProvider, env, second.authorizationUrl.searchParams.get("state") as string, second.cookie);
  assert.equal(repeated.username, result.username);
  assert.equal(repeated.level, 3);

  const stateProvider = provider();
  const stateStart = await begin(stateProvider, env);
  await assert.rejects(
    () => complete(stateProvider, env, "wrong-state", stateStart.cookie),
    (error: unknown) => error instanceof OidcFlowError && error.code === "state_mismatch",
  );

  const tamperedProvider = provider();
  const tamperedStart = await begin(tamperedProvider, env);
  const last = tamperedStart.cookie.at(-1) as string;
  const tamperedCookie = `${tamperedStart.cookie.slice(0, -1)}${last === "A" ? "B" : "A"}`;
  await assert.rejects(
    () => complete(tamperedProvider, env, tamperedStart.authorizationUrl.searchParams.get("state") as string, tamperedCookie),
    (error: unknown) => error instanceof OidcFlowError && error.code === "invalid_transaction",
  );

  const originProvider = provider();
  const originStart = await begin(originProvider, env);
  await assert.rejects(
    () => complete(
      originProvider,
      env,
      originStart.authorizationUrl.searchParams.get("state") as string,
      originStart.cookie,
      "https://other.example/edgesonic/auth/sso/callback",
    ),
    (error: unknown) => error instanceof OidcFlowError && error.code === "transaction_context_mismatch",
  );

  for (const [label, claims] of [
    ["nonce", { nonce: "wrong-nonce" }],
    ["issuer", { iss: "https://other-issuer.example/" }],
    ["audience", { aud: "other-client" }],
    ["expiry", { exp: Math.floor(Date.now() / 1000) - 60 }],
  ] as const) {
    const failingProvider = provider({ claims });
    const failingStart = await begin(failingProvider, env);
    await expectFailure(
      () => complete(failingProvider, env, failingStart.authorizationUrl.searchParams.get("state") as string, failingStart.cookie),
      `${label} validation must fail`,
    );
  }

  const rogue = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const signatureProvider = provider({ signingKey: rogue.privateKey });
  const signatureStart = await begin(signatureProvider, env);
  await expectFailure(
    () => complete(signatureProvider, env, signatureStart.authorizationUrl.searchParams.get("state") as string, signatureStart.cookie),
    "an ID Token signed outside the discovered RS256 JWKS must fail",
  );

  sqlite.prepare("DELETE FROM oidc_identities WHERE issuer = ? AND subject = ?").run(ISSUER, "person-123");
  accessAllowed = false;
  const usersBeforeUnmapped = (sqlite.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number }).count;
  const unmappedProvider = provider();
  const unmappedStart = await begin(unmappedProvider, env);
  await assert.rejects(
    () => complete(unmappedProvider, env, unmappedStart.authorizationUrl.searchParams.get("state") as string, unmappedStart.cookie),
    (error: unknown) => error instanceof OidcFlowError && error.code === "service_access_denied",
    "an unmapped OIDC identity without an Access grant must be rejected without creating a user",
  );
  assert.equal((sqlite.prepare("SELECT COUNT(*) AS count FROM users").get() as { count: number }).count, usersBeforeUnmapped);

  assert.match(clearOidcTransactionCookie(`${APP_ORIGIN}/callback`), /Max-Age=0/);
  console.log("OIDC authorization, verification, mapping, and transaction-cookie checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

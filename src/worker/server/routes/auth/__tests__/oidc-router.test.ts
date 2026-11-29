import { test } from "bun:test";
import { Hono } from "hono";
import * as jose from "jose";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import {
  assertEquals,
  assertExists,
  assertStringIncludes,
} from "@takos/test/assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import * as schema from "../../../../infra/db/schema.ts";
import { accounts, authIdentities } from "../../../../infra/db/schema.ts";
import { generateCodeChallenge } from "../../../../application/services/identity/oidc-pkce.ts";
import type { Env, User } from "../../../../shared/types/index.ts";
import { authOidcRouter } from "../oidc.ts";
import {
  accountsDelegatedAuthorization,
  storeAccountsDelegation,
} from "../../../../application/services/identity/accounts-delegation.ts";

type StoredOidcState = {
  state: string;
  nonce: string;
  code_verifier: string;
  return_to: string;
  expires_at: number;
};

type CreatedSession = {
  id: string;
  user_id: string;
  expires_at: number;
  created_at: number;
  last_rotated_at?: number;
};

function createSessionStore(
  states: StoredOidcState[],
  createdSessions: CreatedSession[] = [],
) {
  return {
    idFromName: (name: string) => name,
    get: (_id: string) => ({
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const body = (await request.json()) as {
          oidcState?: StoredOidcState;
          state?: string;
          session?: CreatedSession;
        };
        const path = new URL(request.url).pathname;
        if (path === "/oidc-state/create" && body.oidcState) {
          states.push(body.oidcState);
          return Response.json({ success: true });
        }
        if (path === "/oidc-state/get") {
          return Response.json({
            oidcState:
              states.find((state) => state.state === body.state) ?? null,
          });
        }
        if (path === "/oidc-state/delete") {
          const index = states.findIndex((state) => state.state === body.state);
          if (index >= 0) states.splice(index, 1);
          return Response.json({ success: true });
        }
        if (path === "/session/create" && body.session) {
          createdSessions.push(body.session);
          return Response.json({ success: true });
        }
        return Response.json({ success: true });
      },
    }),
  };
}

function createEnv(
  input: {
    states?: StoredOidcState[];
    oidcIssuerUrl?: string;
    oidcDiscoveryUrl?: string;
    oidcClientId?: string;
    oidcClientSecret?: string;
    oidcRedirectUri?: string;
    includeSessionStore?: boolean;
    sqlBinding?: unknown;
    createdSessions?: CreatedSession[];
  } = {},
): Env {
  const states = input.states ?? [];
  const sessionStore =
    input.includeSessionStore === false
      ? undefined
      : createSessionStore(states, input.createdSessions);
  return {
    ENCRYPTION_KEY: "test-oidc-delegation-encryption-key",
    PLATFORM: {
      config: {
        adminDomain: "takos.example.test",
        oidcIssuerUrl: input.oidcIssuerUrl,
        oidcDiscoveryUrl: input.oidcDiscoveryUrl,
        oidcClientId: input.oidcClientId,
        oidcClientSecret: input.oidcClientSecret,
        oidcRedirectUri: input.oidcRedirectUri,
      },
      services: {
        sql: input.sqlBinding ? { binding: input.sqlBinding } : undefined,
        notifications: { sessionStore },
      },
      bindings: {},
    },
  } as unknown as Env;
}

async function createAuthTestDb(dbPath: string) {
  const client = createClient({ url: pathToFileURL(dbPath).href });
  await client.executeMultiple(`
    CREATE TABLE accounts (
      id TEXT NOT NULL PRIMARY KEY,
      type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      description TEXT,
      picture TEXT,
      bio TEXT,
      email TEXT UNIQUE,
      trust_tier TEXT NOT NULL DEFAULT 'new',
      setup_completed INTEGER NOT NULL DEFAULT 0,
      default_repository_id TEXT,
      head_snapshot_id TEXT,
      ai_model TEXT DEFAULT 'gpt-5.5',
      model_backend TEXT DEFAULT 'openai',
      security_posture TEXT NOT NULL DEFAULT 'standard',
      owner_account_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE auth_identities (
      id TEXT NOT NULL PRIMARY KEY,
      user_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_sub TEXT NOT NULL,
      email_snapshot TEXT,
      email_kind TEXT NOT NULL DEFAULT 'unknown',
      linked_at TEXT NOT NULL,
      last_login_at TEXT NOT NULL,
      refresh_token_enc TEXT,
      access_token_enc TEXT,
      access_token_expires_at TEXT,
      token_scope TEXT,
      delegated_workspace_id TEXT,
      refresh_lease_id TEXT,
      refresh_lease_expires_at TEXT
    );
    CREATE UNIQUE INDEX idx_auth_identities_provider_sub
      ON auth_identities(provider, provider_sub);
    CREATE TABLE auth_sessions (
      id TEXT NOT NULL PRIMARY KEY,
      account_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      user_agent TEXT,
      ip_address TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  return {
    client,
    db: drizzle(client, { schema }),
  };
}

function createApp() {
  const app = new Hono<{ Bindings: Env; Variables: { user?: User } }>();
  app.route("/auth", authOidcRouter);
  return app;
}

function makeTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "takos-oidc-"));
}

async function removeTempDir(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

test("OIDC login route rejects missing config", async () => {
  const response = await createApp().fetch(
    new Request("https://takos.example.test/auth/oidc/login"),
    createEnv({ includeSessionStore: false }),
  );

  assertEquals(response.status, 500);
  assertStringIncludes(
    await response.text(),
    "Takosumi Accounts OIDC is not configured.",
  );
});

test("OIDC callback rejects when the state cookie is missing or mismatched", async () => {
  const baseConfig = {
    oidcIssuerUrl: "https://accounts.example.test/",
    oidcDiscoveryUrl: "http://accounts.internal:8787",
    oidcClientId: "takos-client",
    oidcClientSecret: "client-secret",
    oidcRedirectUri: "https://takos.example.test/auth/oidc/callback",
  };

  // No state cookie at all: a callback this browser never initiated.
  const missingStates: StoredOidcState[] = [
    {
      state: "state-csrf",
      nonce: "nonce-csrf",
      code_verifier: "verifier-csrf",
      return_to: "/",
      expires_at: Date.now() + 60_000,
    },
  ];
  const missingSessions: CreatedSession[] = [];
  const missingResponse = await createApp().fetch(
    new Request(
      "https://takos.example.test/auth/oidc/callback?code=auth-code&state=state-csrf",
    ),
    createEnv({
      states: missingStates,
      createdSessions: missingSessions,
      sqlBinding: {},
      ...baseConfig,
    }),
  );
  assertEquals(missingResponse.status, 400);
  assertStringIncludes(await missingResponse.text(), "Invalid OIDC state.");
  assertEquals(missingSessions.length, 0);
  // Server-side state must not be consumed by an unbound callback.
  assertEquals(missingStates.length, 1);

  // Cookie present but bound to a different flow than the returned state.
  const mismatchStates: StoredOidcState[] = [
    {
      state: "state-victim",
      nonce: "nonce-victim",
      code_verifier: "verifier-victim",
      return_to: "/",
      expires_at: Date.now() + 60_000,
    },
  ];
  const mismatchSessions: CreatedSession[] = [];
  const mismatchResponse = await createApp().fetch(
    new Request(
      "https://takos.example.test/auth/oidc/callback?code=auth-code&state=state-victim",
      { headers: { Cookie: "__Host-tp_oidc_state=state-attacker" } },
    ),
    createEnv({
      states: mismatchStates,
      createdSessions: mismatchSessions,
      sqlBinding: {},
      ...baseConfig,
    }),
  );
  assertEquals(mismatchResponse.status, 400);
  assertStringIncludes(await mismatchResponse.text(), "Invalid OIDC state.");
  assertEquals(mismatchSessions.length, 0);
  assertEquals(mismatchStates.length, 1);
});

test("OIDC callback exchanges code, verifies id_token, provisions app-local user, and creates a session", async () => {
  const dir = await makeTempDir();
  const authDb = await createAuthTestDb(`${dir}/control.sqlite`);
  const states: StoredOidcState[] = [
    {
      state: "state-1",
      nonce: "nonce-1",
      code_verifier: "verifier-1",
      return_to: "/space-settings",
      expires_at: Date.now() + 60_000,
    },
  ];
  const createdSessions: CreatedSession[] = [];
  const { publicKey, privateKey } = await jose.generateKeyPair("ES256", {
    extractable: true,
  });
  const publicJwk = await jose.exportJWK(publicKey);
  const jwk = { ...publicJwk, alg: "ES256", kid: "test-key" };
  const idToken = await new jose.SignJWT({
    sub: "takosumi-subject-1",
    nonce: "nonce-1",
    email: "takosumi-user@example.test",
    email_verified: true,
    name: "Takosumi User",
    picture: "https://accounts.example.test/avatar.png",
  })
    .setProtectedHeader({ alg: "ES256", kid: "test-key" })
    .setIssuer("https://accounts.example.test")
    .setAudience("takos-client")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
  const tokenRequests: URLSearchParams[] = [];
  let userInfo: Record<string, unknown> = {
    sub: "takosumi-subject-1",
    email: "takosumi-user@example.test",
    name: "Takosumi User",
    picture: "https://accounts.example.test/avatar.png",
    takosumi: { workspace_id: "workspace-parent-1" },
    workspace_memberships: ["workspace-parent-1"],
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const request = new Request(
      input,
      init as globalThis.RequestInit | undefined,
    );
    const url = new URL(request.url);
    if (url.pathname === "/.well-known/openid-configuration") {
      return Response.json({
        issuer: "https://accounts.example.test",
        authorization_endpoint: "https://accounts.example.test/oauth/authorize",
        token_endpoint: "https://accounts.example.test/oauth/token",
        jwks_uri: "https://accounts.example.test/oauth/jwks",
        userinfo_endpoint: "https://accounts.example.test/oauth/userinfo",
      });
    }
    if (request.url === "http://accounts.internal:8787/oauth/token") {
      tokenRequests.push(new URLSearchParams(await request.text()));
      return Response.json({
        access_token: "access-token-1",
        refresh_token: "refresh-token-1",
        id_token: idToken,
        token_type: "Bearer",
        expires_in: 300,
        scope:
          "openid profile email offline_access capsules:read capsules:write",
      });
    }
    if (request.url === "http://accounts.internal:8787/oauth/jwks") {
      return Response.json({ keys: [jwk] });
    }
    if (request.url === "http://accounts.internal:8787/oauth/userinfo") {
      assertEquals(request.redirect, "manual");
      assertEquals(
        request.headers.get("authorization"),
        "Bearer access-token-1",
      );
      return Response.json(userInfo);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    states.unshift({
      ...states[0]!,
      state: "state-workspace-mismatch",
    });
    userInfo = {
      ...userInfo,
      takosumi: { workspace_id: "workspace-other" },
      workspace_memberships: ["workspace-parent-1"],
    };
    const mismatchResponse = await createApp().fetch(
      new Request(
        "https://takos.example.test/auth/oidc/callback?code=auth-code-mismatch&state=state-workspace-mismatch",
        { headers: { Cookie: "__Host-tp_oidc_state=state-workspace-mismatch" } },
      ),
      createEnv({
        states,
        createdSessions,
        sqlBinding: authDb.db,
        oidcIssuerUrl: "https://accounts.example.test/",
        oidcDiscoveryUrl: "http://accounts.internal:8787",
        oidcClientId: "takos-client",
        oidcClientSecret: "client-secret",
        oidcRedirectUri: "https://takos.example.test/auth/oidc/callback",
      }),
    );
    assertEquals(mismatchResponse.status, 400);
    assertStringIncludes(await mismatchResponse.text(), "Invalid UserInfo response.");
    assertEquals(createdSessions.length, 0);
    assertEquals(states.length, 1);

    const expectRejectedUserInfo = async (
      suffix: string,
      rejectedUserInfo: Record<string, unknown>,
    ) => {
      const rejectedState = `state-userinfo-${suffix}`;
      states.unshift({
        ...states[0]!,
        state: rejectedState,
      });
      userInfo = rejectedUserInfo;
      const rejectedResponse = await createApp().fetch(
        new Request(
          `https://takos.example.test/auth/oidc/callback?code=auth-code-${suffix}&state=${rejectedState}`,
          { headers: { Cookie: `__Host-tp_oidc_state=${rejectedState}` } },
        ),
        createEnv({
          states,
          createdSessions,
          sqlBinding: authDb.db,
          oidcIssuerUrl: "https://accounts.example.test/",
          oidcDiscoveryUrl: "http://accounts.internal:8787",
          oidcClientId: "takos-client",
          oidcClientSecret: "client-secret",
          oidcRedirectUri: "https://takos.example.test/auth/oidc/callback",
        }),
      );
      assertEquals(rejectedResponse.status, 400);
      assertStringIncludes(
        await rejectedResponse.text(),
        "Invalid UserInfo response.",
      );
      assertEquals(createdSessions.length, 0);
      assertEquals(states.length, 1);
    };

    await expectRejectedUserInfo("missing-workspace", {
      sub: "takosumi-subject-1",
      email: "takosumi-user@example.test",
    });
    await expectRejectedUserInfo("missing-sub", {
      takosumi: { workspace_id: "workspace-parent-1" },
      workspace_memberships: ["workspace-parent-1"],
    });
    await expectRejectedUserInfo("missing-memberships", {
      sub: "takosumi-subject-1",
      takosumi: { workspace_id: "workspace-parent-1" },
    });
    await expectRejectedUserInfo("extra-membership", {
      sub: "takosumi-subject-1",
      takosumi: { workspace_id: "workspace-parent-1" },
      workspace_memberships: ["workspace-parent-1", "workspace-other"],
    });
    await expectRejectedUserInfo("duplicate-membership", {
      sub: "takosumi-subject-1",
      takosumi: { workspace_id: "workspace-parent-1" },
      workspace_memberships: ["workspace-parent-1", "workspace-parent-1"],
    });

    userInfo = {
      sub: "takosumi-subject-1",
      email: "takosumi-user@example.test",
      name: "Takosumi User",
      picture: "https://accounts.example.test/avatar.png",
      takosumi: { workspace_id: "workspace-parent-1" },
      workspace_memberships: ["workspace-parent-1"],
    };
    tokenRequests.length = 0;
    const response = await createApp().fetch(
      new Request(
        "https://takos.example.test/auth/oidc/callback?code=auth-code-1&state=state-1",
        {
          headers: {
            "User-Agent": "deno-test",
            Cookie: "__Host-tp_oidc_state=state-1",
          },
        },
      ),
      createEnv({
        states,
        createdSessions,
        sqlBinding: authDb.db,
        oidcIssuerUrl: "https://accounts.example.test/",
        oidcDiscoveryUrl: "http://accounts.internal:8787",
        oidcClientId: "takos-client",
        oidcClientSecret: "client-secret",
        oidcRedirectUri: "https://takos.example.test/auth/oidc/callback",
      }),
    );

    assertEquals(response.status, 302);
    assertEquals(response.headers.get("location"), "/setup");
    const setCookies = response.headers.getSetCookie();
    assertEquals(setCookies[0]?.startsWith("__Host-tp_session="), true);
    assertEquals(
      setCookies.some((cookie) => cookie.startsWith("__Host-tp_session=")),
      true,
    );
    // The single-use state cookie is cleared on the successful callback.
    assertEquals(
      setCookies.some(
        (cookie) =>
          cookie.startsWith("__Host-tp_oidc_state=;") &&
          cookie.includes("Max-Age=0"),
      ),
      true,
    );
    assertEquals(states.length, 0);
    assertEquals(createdSessions.length, 1);
    assertEquals(tokenRequests.length, 1);
    assertEquals(tokenRequests[0].get("grant_type"), "authorization_code");
    assertEquals(tokenRequests[0].get("code"), "auth-code-1");
    assertEquals(tokenRequests[0].get("client_id"), "takos-client");
    assertEquals(tokenRequests[0].get("client_secret"), "client-secret");
    assertEquals(tokenRequests[0].get("code_verifier"), "verifier-1");

    const account = await authDb.db
      .select({
        id: accounts.id,
        email: accounts.email,
        name: accounts.name,
        slug: accounts.slug,
        setupCompleted: accounts.setupCompleted,
      })
      .from(accounts)
      .get();
    assertExists(account);
    assertEquals(account.email, "takosumi-user@example.test");
    assertEquals(account.name, "Takosumi User");
    assertEquals(account.setupCompleted, false);
    assertEquals(createdSessions[0].user_id, account.id);

    const identity = await authDb.db
      .select({
        userId: authIdentities.userId,
        provider: authIdentities.provider,
        providerSub: authIdentities.providerSub,
        emailSnapshot: authIdentities.emailSnapshot,
        emailKind: authIdentities.emailKind,
        accessTokenEnc: authIdentities.accessTokenEnc,
        accessTokenExpiresAt: authIdentities.accessTokenExpiresAt,
        refreshTokenEnc: authIdentities.refreshTokenEnc,
        tokenScope: authIdentities.tokenScope,
        delegatedWorkspaceId: authIdentities.delegatedWorkspaceId,
      })
      .from(authIdentities)
      .get();
    assertExists(identity);
    assertEquals(identity.userId, account.id);
    assertEquals(identity.provider, "oidc");
    assertEquals(
      identity.providerSub,
      "https://accounts.example.test#takosumi-subject-1",
    );
    assertEquals(identity.emailSnapshot, "takosumi-user@example.test");
    assertEquals(identity.emailKind, "oidc_verified");
    assertEquals(identity.accessTokenEnc?.includes("access-token-1"), false);
    assertEquals(identity.refreshTokenEnc?.includes("refresh-token-1"), false);
    assertEquals(
      identity.tokenScope,
      "openid profile email offline_access capsules:read capsules:write",
    );
    assertEquals(identity.delegatedWorkspaceId, "workspace-parent-1");
    // Current Accounts claims keep the workspace selector; ordinary accounts
    // from the additive protocol have no operator workspace authority.
    const appCases = [
      { name: "current-owner", claims: { capsule_id: "cap-takos", workspace_id: "workspace-parent-1", role: "owner" }, memberships: ["workspace-parent-1"], workspaceId: "workspace-parent-1" },
      { name: "current-member", claims: { capsule_id: "cap-takos", workspace_id: "workspace-parent-1", role: "member" }, memberships: ["workspace-parent-1"], workspaceId: "workspace-parent-1" },
      ...["owner", "member", undefined].map((appRole) => ({
        name: `new-${appRole ?? "ordinary"}`,
        claims: { capsule_id: "cap-takos", ...(appRole ? { app_role: appRole } : {}) },
        memberships: appRole ? undefined : [], workspaceId: null,
      })),
      { name: "no-app-config", claims: { capsule_id: "foreign-app", workspace_id: "workspace-parent-1", role: "member" }, memberships: ["workspace-parent-1"], workspaceId: "workspace-parent-1" },
    ];
    for (const appCase of appCases) {
      const appState = `state-app-${appCase.name}`;
      states.push({
        state: appState,
        nonce: "nonce-1",
        code_verifier: "verifier-app",
        return_to: "/",
        expires_at: Date.now() + 60_000,
      });
      userInfo = {
        sub: "takosumi-subject-1",
        takosumi: appCase.claims,
        ...(appCase.memberships ? { workspace_memberships: appCase.memberships } : {}),
      };
      const env = createEnv({
        states, createdSessions, sqlBinding: authDb.db,
        oidcIssuerUrl: "https://accounts.example.test/",
        oidcDiscoveryUrl: "http://accounts.internal:8787",
        oidcClientId: "takos-client",
      });
      if (appCase.name !== "no-app-config") env.APP_CAPSULE_ID = "cap-takos";
      const appResponse = await createApp().fetch(new Request(
        `https://takos.example.test/auth/oidc/callback?code=app-code&state=${appState}`,
        { headers: { Cookie: `__Host-tp_oidc_state=${appState}` } },
      ), env);
      assertEquals(appResponse.status, 302);
      const saved = await authDb.db.select({
        workspaceId: authIdentities.delegatedWorkspaceId,
      }).from(authIdentities).get();
      assertEquals(saved?.workspaceId, appCase.workspaceId);
    }

    assertEquals(
      Date.parse(identity.accessTokenExpiresAt ?? "") > Date.now(),
      true,
    );
  } finally {
    globalThis.fetch = originalFetch;
    authDb.client.close();
    await removeTempDir(dir);
  }
});

for (const workspaceId of ["workspace-delegation", undefined]) {
test(`Accounts delegation refreshes once (${workspaceId ?? "app-scoped"}) and reuses encrypted access`, async () => {
  const dir = await makeTempDir();
  const authDb = await createAuthTestDb(`${dir}/delegation.sqlite`);
  const now = new Date().toISOString();
  await authDb.db.insert(accounts).values({
    id: "user-delegation",
    type: "user",
    status: "active",
    name: "Delegated User",
    slug: "delegated-user",
    setupCompleted: true,
    createdAt: now,
    updatedAt: now,
  });
  await authDb.db.insert(authIdentities).values({
    id: "identity-delegation",
    userId: "user-delegation",
    provider: "oidc",
    providerSub: "https://accounts.example.test#pairwise-subject",
    emailKind: "unknown",
    linkedAt: now,
    lastLoginAt: now,
  });
  await storeAccountsDelegation({
    db: authDb.db,
    encryptionKey: "test-oidc-delegation-encryption-key",
    identityId: "identity-delegation",
    tokens: {
      access_token: "expired-access-token",
      refresh_token: "refresh-token-before-rotation",
      expires_in: 300,
      scope: "openid offline_access capsules:read capsules:write",
    },
    fallbackScope: "openid capsules:read capsules:write",
    ...(workspaceId ? { workspaceId } : {}),
  });
  await authDb.db.update(authIdentities).set({
    accessTokenExpiresAt: new Date(Date.now() - 1_000).toISOString(),
  });

  const requests: URLSearchParams[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input, init) => {
    requests.push(new URLSearchParams(String(init?.body ?? "")));
    return Response.json({
      access_token: "fresh-access-token",
      refresh_token: "refresh-token-after-rotation",
      expires_in: 300,
      scope: "openid offline_access capsules:read capsules:write",
    });
  }) as typeof fetch;

  try {
    const input = {
      db: authDb.db,
      encryptionKey: "test-oidc-delegation-encryption-key",
      userId: "user-delegation",
      issuer: "https://accounts.example.test",
      clientId: "takos-client",
      clientSecret: "takos-client-secret",
      access: "write" as const,
    };
    assertEquals(await accountsDelegatedAuthorization(input), {
      accessToken: "fresh-access-token",
      ...(workspaceId ? { workspaceId } : {}),
      subjectId: "pairwise-subject",
    });
    assertEquals(await accountsDelegatedAuthorization(input), {
      accessToken: "fresh-access-token",
      ...(workspaceId ? { workspaceId } : {}),
      subjectId: "pairwise-subject",
    });
    assertEquals(requests.length, 1);
    assertEquals(requests[0].get("grant_type"), "refresh_token");
    assertEquals(requests[0].get("client_id"), "takos-client");
    assertEquals(requests[0].get("client_secret"), "takos-client-secret");
    assertEquals(
      requests[0].get("refresh_token"),
      "refresh-token-before-rotation",
    );
    const identity = await authDb.db
      .select({
        accessTokenEnc: authIdentities.accessTokenEnc,
        refreshTokenEnc: authIdentities.refreshTokenEnc,
        refreshLeaseId: authIdentities.refreshLeaseId,
      })
      .from(authIdentities)
      .get();
    assertEquals(
      identity?.accessTokenEnc?.includes("fresh-access-token"),
      false,
    );
    assertEquals(
      identity?.refreshTokenEnc?.includes("refresh-token-after-rotation"),
      false,
    );
    assertEquals(identity?.refreshLeaseId, null);
  } finally {
    globalThis.fetch = originalFetch;
    authDb.client.close();
    await removeTempDir(dir);
  }
});

}

test("Accounts delegation retains the current refresh token when rotation is omitted", async () => {
  const dir = await makeTempDir();
  const authDb = await createAuthTestDb(`${dir}/delegation-no-rotation.sqlite`);
  const now = new Date().toISOString();
  await authDb.db.insert(accounts).values({
    id: "user-delegation-no-rotation",
    type: "user",
    status: "active",
    name: "Delegated User",
    slug: "delegated-user-no-rotation",
    setupCompleted: true,
    createdAt: now,
    updatedAt: now,
  });
  await authDb.db.insert(authIdentities).values({
    id: "identity-delegation-no-rotation",
    userId: "user-delegation-no-rotation",
    provider: "oidc",
    providerSub: "https://accounts.example.test#pairwise-subject-no-rotation",
    emailKind: "unknown",
    linkedAt: now,
    lastLoginAt: now,
  });
  await storeAccountsDelegation({
    db: authDb.db,
    encryptionKey: "test-oidc-delegation-encryption-key",
    identityId: "identity-delegation-no-rotation",
    tokens: {
      access_token: "expired-access-token",
      refresh_token: "stable-refresh-token",
      expires_in: 300,
      scope: "openid offline_access capsules:read",
    },
    fallbackScope: "openid capsules:read",
    workspaceId: "workspace-delegation-no-rotation",
  });
  await authDb.db.update(authIdentities).set({
    accessTokenExpiresAt: new Date(Date.now() - 1_000).toISOString(),
  });
  const before = await authDb.db
    .select({
      refreshTokenEnc: authIdentities.refreshTokenEnc,
    })
    .from(authIdentities)
    .get();

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    Response.json({
      access_token: "fresh-access-token-without-rotation",
      expires_in: 300,
      scope: "openid offline_access capsules:read",
    })) as typeof fetch;

  try {
    const authorization = await accountsDelegatedAuthorization({
      db: authDb.db,
      encryptionKey: "test-oidc-delegation-encryption-key",
      userId: "user-delegation-no-rotation",
      issuer: "https://accounts.example.test",
      clientId: "takos-client",
      access: "read",
    });
    assertEquals(authorization, {
      accessToken: "fresh-access-token-without-rotation",
      workspaceId: "workspace-delegation-no-rotation",
      subjectId: "pairwise-subject-no-rotation",
    });
    const after = await authDb.db
      .select({
        refreshTokenEnc: authIdentities.refreshTokenEnc,
      })
      .from(authIdentities)
      .get();
    assertEquals(after?.refreshTokenEnc, before?.refreshTokenEnc);
  } finally {
    globalThis.fetch = originalFetch;
    authDb.client.close();
    await removeTempDir(dir);
  }
});

test("OIDC callback does NOT link a new subject to an existing account by verified email (account-takeover prevention)", async () => {
  const dir = await makeTempDir();
  const authDb = await createAuthTestDb(`${dir}/control.sqlite`);
  const timestamp = new Date().toISOString();
  await authDb.db.insert(accounts).values({
    id: "legacy-user-1",
    type: "user",
    status: "active",
    email: "legacy@example.test",
    name: "Legacy User",
    slug: "legacy-user",
    picture: null,
    setupCompleted: true,
    createdAt: timestamp,
    updatedAt: timestamp,
  });

  const states: StoredOidcState[] = [
    {
      state: "state-legacy",
      nonce: "nonce-legacy",
      code_verifier: "verifier-legacy",
      return_to: "/spaces",
      expires_at: Date.now() + 60_000,
    },
  ];
  const createdSessions: CreatedSession[] = [];
  const { publicKey, privateKey } = await jose.generateKeyPair("ES256", {
    extractable: true,
  });
  const publicJwk = await jose.exportJWK(publicKey);
  const jwk = { ...publicJwk, alg: "ES256", kid: "legacy-key" };
  const idToken = await new jose.SignJWT({
    sub: "takosumi-legacy-subject",
    nonce: "nonce-legacy",
    email: "legacy@example.test",
    email_verified: true,
    name: "Accounts Name",
  })
    .setProtectedHeader({ alg: "ES256", kid: "legacy-key" })
    .setIssuer("https://accounts.example.test")
    .setAudience("takos-client")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const request = new Request(
      input,
      init as globalThis.RequestInit | undefined,
    );
    const url = new URL(request.url);
    if (url.pathname === "/.well-known/openid-configuration") {
      return Response.json({
        issuer: "https://accounts.example.test",
        authorization_endpoint: "https://accounts.example.test/oauth/authorize",
        token_endpoint: "https://accounts.example.test/oauth/token",
        jwks_uri: "https://accounts.example.test/oauth/jwks",
        userinfo_endpoint: "https://accounts.example.test/oauth/userinfo",
      });
    }
    if (request.url === "http://accounts.internal:8787/oauth/token") {
      return Response.json({
        access_token: "access-token-legacy",
        refresh_token: "refresh-token-legacy",
        id_token: idToken,
        token_type: "Bearer",
        expires_in: 300,
        scope:
          "openid profile email offline_access capsules:read capsules:write",
      });
    }
    if (request.url === "http://accounts.internal:8787/oauth/jwks") {
      return Response.json({ keys: [jwk] });
    }
    if (request.url === "http://accounts.internal:8787/oauth/userinfo") {
      return Response.json({
        sub: "takosumi-legacy-subject",
        email: "legacy@example.test",
        email_verified: true,
        name: "Accounts Name",
        takosumi: { workspace_id: "workspace-parent-legacy" },
        workspace_memberships: ["workspace-parent-legacy"],
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  try {
    const response = await createApp().fetch(
      new Request(
        "https://takos.example.test/auth/oidc/callback?code=auth-code-legacy&state=state-legacy",
        { headers: { Cookie: "__Host-tp_oidc_state=state-legacy" } },
      ),
      createEnv({
        states,
        createdSessions,
        sqlBinding: authDb.db,
        oidcIssuerUrl: "https://accounts.example.test/",
        oidcDiscoveryUrl: "http://accounts.internal:8787",
        oidcClientId: "takos-client",
        oidcClientSecret: "client-secret",
        oidcRedirectUri: "https://takos.example.test/auth/oidc/callback",
      }),
    );

    assertEquals(response.status, 302);
    // A freshly-provisioned account has not completed setup, so the callback
    // routes to onboarding rather than the requested return_to.
    assertEquals(response.headers.get("location"), "/setup");
    assertEquals(createdSessions.length, 1);
    // SECURITY: a brand-new (issuer, sub) carrying a verified email that matches
    // an existing account MUST NOT be logged in as that account — email is
    // transferable/reusable, so auto-linking by email is account takeover. The
    // new subject gets its OWN account instead.
    const newUserId = createdSessions[0].user_id;
    assertEquals(newUserId === "legacy-user-1", false);

    const accountRows = await authDb.db
      .select({
        id: accounts.id,
        email: accounts.email,
        name: accounts.name,
      })
      .from(accounts)
      .all();
    assertEquals(accountRows.length, 2);

    // The existing account is untouched and keeps its email.
    const legacy = accountRows.find((row) => row.id === "legacy-user-1");
    assertExists(legacy);
    assertEquals(legacy.email, "legacy@example.test");
    assertEquals(legacy.name, "Legacy User");

    // The new account owns the new subject and does NOT steal the email — it is
    // dropped to null on the unique-email collision rather than hijacked.
    const fresh = accountRows.find((row) => row.id === newUserId);
    assertExists(fresh);
    assertEquals(fresh.email, null);

    const identity = await authDb.db
      .select({
        userId: authIdentities.userId,
        provider: authIdentities.provider,
        providerSub: authIdentities.providerSub,
        emailSnapshot: authIdentities.emailSnapshot,
        emailKind: authIdentities.emailKind,
      })
      .from(authIdentities)
      .get();
    assertExists(identity);
    assertEquals(identity, {
      userId: newUserId,
      provider: "oidc",
      providerSub: "https://accounts.example.test#takosumi-legacy-subject",
      emailSnapshot: "legacy@example.test",
      emailKind: "oidc_verified",
    });
    assertEquals(identity.userId === "legacy-user-1", false);
  } finally {
    globalThis.fetch = originalFetch;
    authDb.client.close();
    await removeTempDir(dir);
  }
});

test("OIDC login route redirects to issuer authorization endpoint", async () => {
  const states: StoredOidcState[] = [];
  const discoveryRequests: Request[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input, init) => {
    const request = new Request(
      input,
      init as globalThis.RequestInit | undefined,
    );
    discoveryRequests.push(request);
    return Promise.resolve(
      Response.json({
        issuer: "https://accounts.example.test",
        authorization_endpoint: "https://accounts.example.test/oauth/authorize",
        token_endpoint: "https://accounts.example.test/oauth/token",
        jwks_uri: "https://accounts.example.test/oauth/jwks",
      }),
    );
  }) as typeof fetch;

  try {
    const response = await createApp().fetch(
      new Request(
        "https://takos.example.test/auth/oidc/login?return_to=%2Fspace-settings",
      ),
      createEnv({
        states,
        oidcIssuerUrl: "https://accounts.example.test/",
        oidcDiscoveryUrl: "http://accounts.internal:8787",
        oidcClientId: "takos-client",
        oidcRedirectUri: "https://takos.example.test/auth/oidc/callback",
      }),
    );

    assertEquals(response.status, 302);
    assertEquals(
      discoveryRequests[0]?.url,
      "http://accounts.internal:8787/.well-known/openid-configuration",
    );
    assertEquals(
      discoveryRequests[0]?.headers.get("accept"),
      "application/json",
    );

    const location = response.headers.get("location");
    const redirect = new URL(location ?? "");
    assertEquals(
      `${redirect.origin}${redirect.pathname}`,
      "https://accounts.example.test/oauth/authorize",
    );

    // Login initiation binds the OAuth state to this browser via a short-lived
    // HttpOnly cookie whose value equals the `state` query param.
    const stateCookie = response.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith("__Host-tp_oidc_state="));
    assertExists(stateCookie);
    assertStringIncludes(
      stateCookie,
      `__Host-tp_oidc_state=${redirect.searchParams.get("state")}`,
    );
    assertStringIncludes(stateCookie, "HttpOnly");
    assertStringIncludes(stateCookie, "Secure");
    assertStringIncludes(stateCookie, "SameSite=Lax");
    assertEquals(redirect.searchParams.get("response_type"), "code");
    assertEquals(redirect.searchParams.get("client_id"), "takos-client");
    assertEquals(redirect.searchParams.get("workspace_id"), null);
    assertEquals(
      redirect.searchParams.get("redirect_uri"),
      "https://takos.example.test/auth/oidc/callback",
    );
    assertEquals(
      redirect.searchParams.get("scope"),
      "openid profile email offline_access capsules:read capsules:write",
    );
    assertEquals(redirect.searchParams.get("code_challenge_method"), "S256");

    const stored = states[0];
    assertEquals(stored.state, redirect.searchParams.get("state"));
    assertEquals(stored.nonce, redirect.searchParams.get("nonce"));
    assertEquals(stored.return_to, "/space-settings");
    assertEquals("workspace_id" in stored, false);
    assertEquals(stored.code_verifier.length >= 43, true);
    assertEquals(stored.expires_at > Date.now(), true);
    assertEquals(
      redirect.searchParams.get("code_challenge"),
      await generateCodeChallenge(stored.code_verifier, "S256"),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

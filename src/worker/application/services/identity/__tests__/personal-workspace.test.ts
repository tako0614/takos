import { expect, spyOn, test } from "bun:test";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";

import type { Env } from "../../../../shared/types/index.ts";
import { spaceCrudWriteDeps } from "../space-crud-write.ts";
import { getOrCreatePersonalWorkspace } from "../spaces.ts";

test("personal workspace repairs its ownership before preinstall and skips unresolved users", async () => {
  const client = createClient({ url: ":memory:" });
  const env = { DB: drizzle(client) } as unknown as Env;
  const activeOwners = () => client.execute(`
    SELECT account_id FROM account_memberships
    WHERE account_id = member_id AND role = 'owner' AND status = 'active'
  `);
  const ownersAtEnqueue: unknown[][] = [];
  const enqueue = spyOn(spaceCrudWriteDeps, "enqueueFeaturedAppPreinstallJob")
    .mockImplementation(async () => {
      ownersAtEnqueue.push((await activeOwners()).rows.map((row) => row.account_id));
      return null;
    });

  try {
    await client.executeMultiple(`
      CREATE TABLE accounts (
        id TEXT PRIMARY KEY, type TEXT NOT NULL, status TEXT NOT NULL,
        name TEXT NOT NULL, slug TEXT NOT NULL, description TEXT,
        owner_account_id TEXT, security_posture TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE account_memberships (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL, member_id TEXT NOT NULL,
        role TEXT NOT NULL, status TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE (account_id, member_id)
      );
      INSERT INTO accounts VALUES
        ('active', 'user', 'active', 'Active', 'active', NULL, NULL, 'standard', 't0', 't0'),
        ('blocked', 'user', 'active', 'Blocked', 'blocked', NULL, NULL, 'standard', 't0', 't0'),
        ('suspended', 'user', 'suspended', 'Suspended', 'suspended', NULL, NULL, 'standard', 't0', 't0');
      INSERT INTO account_memberships VALUES
        ('blocked-owner', 'blocked', 'blocked', 'owner', 'suspended', 't0', 't0');
    `);

    expect(await getOrCreatePersonalWorkspace(env, "active")).toEqual({
      id: "active",
      name: "Active",
      slug: "active",
      description: null,
      is_default: true,
      security_posture: "standard",
      created_at: "t0",
      updated_at: "t0",
    });
    expect((await getOrCreatePersonalWorkspace(env, "active"))?.id).toBe("active");
    expect(await getOrCreatePersonalWorkspace(env, "blocked")).toBeNull();
    expect(await getOrCreatePersonalWorkspace(env, "suspended")).toBeNull();
    expect(await getOrCreatePersonalWorkspace(env, "unknown")).toBeNull();
    expect(ownersAtEnqueue).toEqual([["active"], ["active"]]);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenLastCalledWith(env, {
      spaceId: "active",
      createdByAccountId: "active",
      timestamp: expect.any(String),
    });
    const memberships = await client.execute(
      "SELECT count(*) AS count FROM account_memberships",
    );
    expect(memberships.rows[0]?.count).toBe(2);
  } finally {
    enqueue.mockRestore();
    client.close();
  }
});

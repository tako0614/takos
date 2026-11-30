import { test } from "bun:test";
import { assertEquals } from "@takos/test/assert";

import { splitSqlStatements } from "../sql-statements.ts";

test("splitSqlStatements splits multiple statements while preserving quoted semicolons", () => {
  const statements = splitSqlStatements(`
    CREATE TABLE demo (id INTEGER PRIMARY KEY, note TEXT);
    INSERT INTO demo (note) VALUES ('hello; world');
    UPDATE demo SET note = 'done' WHERE id = 1;
  `);

  assertEquals(statements, [
    "CREATE TABLE demo (id INTEGER PRIMARY KEY, note TEXT)",
    "INSERT INTO demo (note) VALUES ('hello; world')",
    "UPDATE demo SET note = 'done' WHERE id = 1",
  ]);
});

test("splitSqlStatements ignores empty statements", () => {
  const statements = splitSqlStatements(" ; SELECT 1; ; ");

  assertEquals(statements, ["SELECT 1"]);
});

test("splitSqlStatements handles doubled-quote escapes (no backslash escape)", () => {
  // Standard SQL `''` escape inside a literal must NOT terminate the literal.
  assertEquals(
    splitSqlStatements("INSERT INTO t (v) VALUES ('it''s; fine'); SELECT 1"),
    ["INSERT INTO t (v) VALUES ('it''s; fine')", "SELECT 1"],
  );
});

test("splitSqlStatements treats trailing backslash in a literal as data, not an escape", () => {
  // A literal ending in `\` before the closing quote must still close the
  // string; the previous backslash-escape logic left the parser in-string and
  // merged the next statement into it.
  assertEquals(
    splitSqlStatements("INSERT INTO t (p) VALUES ('C:\\'); SELECT 2"),
    ["INSERT INTO t (p) VALUES ('C:\\')", "SELECT 2"],
  );
});

test("splitSqlStatements handles doubled double-quote in identifiers", () => {
  assertEquals(
    splitSqlStatements('SELECT "weird""col" FROM t; SELECT 3'),
    ['SELECT "weird""col" FROM t', "SELECT 3"],
  );
});

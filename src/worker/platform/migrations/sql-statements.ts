export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inLineComment = false;
  let inBlockComment = false;
  let inTrigger = false;
  let dollarQuoteTag: string | null = null;

  for (let index = 0; index < sql.length; index += 1) {
    const char = sql[index];
    const previous = index > 0 ? sql[index - 1] : "";
    const next = index + 1 < sql.length ? sql[index + 1] : "";

    if (dollarQuoteTag) {
      if (sql.startsWith(dollarQuoteTag, index)) {
        current += dollarQuoteTag;
        index += dollarQuoteTag.length - 1;
        dollarQuoteTag = null;
      } else {
        current += char;
      }
      continue;
    }

    if (inLineComment) {
      current += char;
      if (char === "\n") inLineComment = false;
      continue;
    }

    if (inBlockComment) {
      current += char;
      if (previous === "*" && char === "/") inBlockComment = false;
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote && char === "-" && next === "-") {
      inLineComment = true;
      current += char;
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote && char === "/" && next === "*") {
      inBlockComment = true;
      current += char;
      continue;
    }

    if (!inSingleQuote && !inDoubleQuote && char === "$") {
      const dollarQuoteMatch = sql.slice(index).match(
        /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/,
      );
      if (dollarQuoteMatch) {
        dollarQuoteTag = dollarQuoteMatch[0];
        current += dollarQuoteTag;
        index += dollarQuoteTag.length - 1;
        continue;
      }
    }

    // String/identifier quoting uses the SQL standard doubled-quote escape
    // (`''` and `""`), NOT a backslash escape: standard-conforming Postgres and
    // SQLite do not treat `\` as a quote escape. When the matching quote is
    // doubled we consume both characters and stay in-string; otherwise we
    // toggle. This matches the Node binding's SQL tokenizer so both parsers
    // agree on the same input.
    if (char === "'" && !inDoubleQuote) {
      if (inSingleQuote && next === "'") {
        current += char + next;
        index += 1;
        continue;
      }
      inSingleQuote = !inSingleQuote;
    } else if (char === '"' && !inSingleQuote) {
      if (inDoubleQuote && next === '"') {
        current += char + next;
        index += 1;
        continue;
      }
      inDoubleQuote = !inDoubleQuote;
    }

    current += char;
    if (char === ";" && !inSingleQuote && !inDoubleQuote) {
      const trimmed = current.trim();
      if (!trimmed || /^;+$/u.test(trimmed)) {
        current = "";
        continue;
      }
      if (!inTrigger && /\bCREATE\s+TRIGGER\b/i.test(trimmed)) {
        inTrigger = true;
      }
      if (inTrigger) {
        if (/\bEND;\s*$/i.test(trimmed)) {
          statements.push(trimmed);
          current = "";
          inTrigger = false;
        }
      } else {
        statements.push(trimmed.replace(/;+$/u, ""));
        current = "";
      }
    }
  }

  const trailing = current.trim();
  if (trailing && !/^;+$/u.test(trailing)) {
    statements.push(trailing.replace(/;+$/u, ""));
  }
  return statements;
}

export function stripLeadingSqlComments(statement: string): string {
  return statement
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .trim();
}

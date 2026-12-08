import { Router } from "express";
import {
  db,
  pool,
  wordsTable,
  wordRelationsTable,
  srsCardsTable,
  studyActivityTable,
  categoriesTable,
  categoryWordsTable,
  pinnedWordsTable,
} from "@workspace/db";
import { eq, inArray, asc } from "drizzle-orm";
import { getUserId, requireAdmin } from "../middleware/auth";
import { ownerOnly } from "../lib/userScope";

const router = Router();

router.get("/backup", async (req, res, next) => {
  try {
    const userId = getUserId(req);

    const words = await db
      .select()
      .from(wordsTable)
      .where(ownerOnly(userId, wordsTable.userId))
      .orderBy(asc(wordsTable.id));

    const wordIds = words.map((w) => w.id);

    const categories = await db
      .select()
      .from(categoriesTable)
      .where(ownerOnly(userId, categoriesTable.userId))
      .orderBy(asc(categoriesTable.id));

    const categoryIds = categories.map((c) => c.id);

    const [
      relations,
      srsCards,
      studyActivity,
      categoryWords,
      pinnedWords,
    ] = await Promise.all([
      wordIds.length > 0
        ? db
            .select()
            .from(wordRelationsTable)
            .where(inArray(wordRelationsTable.wordId, wordIds))
        : Promise.resolve([]),
      wordIds.length > 0
        ? db
            .select()
            .from(srsCardsTable)
            .where(inArray(srsCardsTable.wordId, wordIds))
            .orderBy(asc(srsCardsTable.id))
        : Promise.resolve([]),
      db
        .select()
        .from(studyActivityTable)
        .where(eq(studyActivityTable.userId, userId))
        .orderBy(asc(studyActivityTable.date)),
      categoryIds.length > 0
        ? db
            .select()
            .from(categoryWordsTable)
            .where(inArray(categoryWordsTable.categoryId, categoryIds))
        : Promise.resolve([]),
      db
        .select()
        .from(pinnedWordsTable)
        .where(eq(pinnedWordsTable.userId, userId))
        .orderBy(asc(pinnedWordsTable.scope), asc(pinnedWordsTable.wordId)),
    ]);

    res.json({
      version: 1,
      exportedAt: new Date().toISOString(),
      words: words.map((w) => ({
        ...w,
        createdAt: w.createdAt.toISOString(),
        updatedAt: w.updatedAt.toISOString(),
      })),
      relations,
      srsCards: srsCards.map((c) => ({
        ...c,
        due: c.due.toISOString(),
        lastReview: c.lastReview?.toISOString() ?? null,
        createdAt: c.createdAt.toISOString(),
        updatedAt: c.updatedAt.toISOString(),
      })),
      studyActivity,
      categories,
      categoryWords,
      pinnedWords: pinnedWords.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
      })),
    });
  } catch (err) {
    next(err);
  }
});

/** Short-lived secrets: never written to a backup file. */
const SKIPPED_TABLES = new Set(["sessions", "password_reset_tokens"]);
const DUMP_BATCH = 1000;

/** Parent tables before children, so a restore satisfies foreign keys. */
function foreignKeyOrder(tables: string[], edges: { child: string; parent: string }[]) {
  const ordered: string[] = [];
  const state = new Map<string, "visiting" | "done">();
  const parents = new Map<string, string[]>();
  for (const { child, parent } of edges) {
    if (child === parent) continue;
    parents.set(child, [...(parents.get(child) ?? []), parent]);
  }
  const visit = (table: string) => {
    if (state.get(table)) return;
    state.set(table, "visiting");
    for (const parent of parents.get(table) ?? []) {
      if (tables.includes(parent)) visit(parent);
    }
    state.set(table, "done");
    ordered.push(table);
  };
  [...tables].sort().forEach(visit);
  return ordered;
}

function ident(name: string) {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Full data dump of the public schema as plain SQL (admin only). */
router.get("/backup/database", requireAdmin, async (_req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const tableRows = await client.query<{ name: string }>(
      `select table_name as name from information_schema.tables
       where table_schema = 'public' and table_type = 'BASE TABLE'`,
    );
    const tables = tableRows.rows
      .map((row) => row.name)
      .filter((name) => !SKIPPED_TABLES.has(name));
    const fkRows = await client.query<{ child: string; parent: string }>(
      `select c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent
       from pg_constraint c
       join pg_namespace n on n.oid = c.connamespace
       where c.contype = 'f' and n.nspname = 'public'`,
    );
    const strip = (name: string) => name.replace(/^public\./, "").replace(/^"|"$/g, "");
    const order = foreignKeyOrder(
      tables,
      fkRows.rows.map((row) => ({ child: strip(row.child), parent: strip(row.parent) })),
    );

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    res.setHeader("Content-Type", "application/sql; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="kanji-trainer-db-${stamp}.sql"`,
    );
    res.write(
      `-- kanji-trainer database backup (data only, schema "public")\n` +
        `-- Created ${new Date().toISOString()}\n` +
        `-- Restore into an empty database that already has the schema (pnpm db:push), e.g.\n` +
        `--   psql "$DATABASE_URL" -f this-file.sql\n` +
        `-- Skipped tables: ${[...SKIPPED_TABLES].join(", ")}\n\n` +
        `BEGIN;\nSET client_encoding = 'UTF8';\n\n`,
    );

    for (const table of order) {
      const cols = await client.query<{ name: string; identity: string | null }>(
        `select column_name as name, identity_generation as identity
         from information_schema.columns
         where table_schema = 'public' and table_name = $1 and is_generated = 'NEVER'
         order by ordinal_position`,
        [table],
      );
      if (cols.rows.length === 0) continue;
      const columnList = cols.rows.map((col) => ident(col.name)).join(", ");
      const literal = cols.rows
        .map((col) => `quote_nullable(${ident(col.name)})`)
        .join(` || ', ' || `);
      const overriding = cols.rows.some((col) => col.identity === "ALWAYS")
        ? " OVERRIDING SYSTEM VALUE"
        : "";
      res.write(`-- ${table}\n`);
      for (let offset = 0; ; offset += DUMP_BATCH) {
        const batch = await client.query<{ v: string }>(
          `select ${literal} as v from ${ident(table)} order by ctid limit $1 offset $2`,
          [DUMP_BATCH, offset],
        );
        if (batch.rows.length === 0) break;
        res.write(
          batch.rows
            .map((row) => `INSERT INTO ${ident(table)} (${columnList})${overriding} VALUES (${row.v});\n`)
            .join(""),
        );
        if (batch.rows.length < DUMP_BATCH) break;
      }
      res.write("\n");
    }

    const sequences = await client.query<{ name: string; value: string | null }>(
      `select sequencename as name, last_value::text as value
       from pg_sequences where schemaname = 'public'`,
    );
    for (const seq of sequences.rows) {
      if (seq.value == null) continue;
      res.write(`SELECT setval('public.${ident(seq.name)}', ${Number(seq.value)}, true);\n`);
    }
    res.write("\nCOMMIT;\n");
    await client.query("COMMIT");
    res.end();
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if (res.headersSent) res.destroy(err as Error);
    else next(err);
  } finally {
    client.release();
  }
});

export default router;

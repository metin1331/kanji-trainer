import { Router } from "express";
import { db, mojiMoriSubjectsTable } from "@workspace/db";
import { and, asc, eq, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import { requireAdmin } from "../middleware/auth";
import {
  kanjiCharacters,
  keepAudiosForReadings,
  missingKanji,
  parseVocabularyInput,
  type VocabularyInput,
} from "../lib/mojiMoriVocabAdmin";

/** Admin CRUD for the shared vocabulary catalog. */
const router = Router();
router.use("/mojimori/admin", requireAdmin);

const VOCAB = "vocabulary";
const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
/** Serializes id allocation for new subjects (ids are not a sequence). */
const NEW_ID_LOCK = 7_313_001;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;

function positiveInt(value: unknown): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function escapeLike(value: string): string {
  return value.replace(/[%_\\]/g, "\\$&");
}

function primaryOf<T extends { primary: boolean }>(items: T[]): T | undefined {
  return items.find((item) => item.primary) ?? items[0];
}

type KanjiRef = {
  id: number;
  characters: string;
  level: number;
  primaryMeaning: string;
  readings: { reading: string; type?: string; primary: boolean }[];
};

/** Kanji cards for each kanji in the word, in word order. */
async function kanjiFor(exec: Executor, characters: string) {
  const chars = kanjiCharacters(characters);
  if (chars.length === 0) return { found: [] as KanjiRef[], missing: [] as string[] };
  const rows = await exec
    .select({
      id: mojiMoriSubjectsTable.id,
      characters: mojiMoriSubjectsTable.characters,
      level: mojiMoriSubjectsTable.level,
      meanings: mojiMoriSubjectsTable.meanings,
      readings: mojiMoriSubjectsTable.readings,
    })
    .from(mojiMoriSubjectsTable)
    .where(
      and(
        eq(mojiMoriSubjectsTable.objectType, "kanji"),
        inArray(mojiMoriSubjectsTable.characters, chars),
      ),
    )
    .orderBy(asc(mojiMoriSubjectsTable.level), asc(mojiMoriSubjectsTable.id));
  const byChar = new Map<string, KanjiRef>();
  for (const row of rows) {
    if (row.characters && !byChar.has(row.characters)) {
      byChar.set(row.characters, {
        id: row.id,
        characters: row.characters,
        level: row.level,
        primaryMeaning: primaryOf(row.meanings)?.meaning ?? "",
        readings: row.readings.map((r) => ({ reading: r.reading, type: r.type, primary: r.primary })),
      });
    }
  }
  return {
    found: chars.flatMap((char) => byChar.get(char) ?? []),
    missing: missingKanji(characters, byChar.keys()),
  };
}

function missingMessage(missing: string[]) {
  return `No kanji card for: ${missing.join(" ")}. Add the kanji first.`;
}

async function duplicateOf(exec: Executor, characters: string, exceptId?: number) {
  const [row] = await exec
    .select({ id: mojiMoriSubjectsTable.id })
    .from(mojiMoriSubjectsTable)
    .where(
      and(
        eq(mojiMoriSubjectsTable.objectType, VOCAB),
        eq(mojiMoriSubjectsTable.characters, characters),
        exceptId ? ne(mojiMoriSubjectsTable.id, exceptId) : undefined,
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/** Keeps kanji -> vocabulary links in step with the word's component kanji. */
async function relinkKanji(tx: Tx, vocabId: number, before: number[], after: number[]) {
  const removed = before.filter((id) => !after.includes(id));
  const added = after.filter((id) => !before.includes(id));
  if (removed.length) {
    await tx
      .update(mojiMoriSubjectsTable)
      .set({
        amalgamationSubjectIds: sql`array_remove(${mojiMoriSubjectsTable.amalgamationSubjectIds}, ${vocabId}::int)`,
        updatedAt: new Date(),
      })
      .where(inArray(mojiMoriSubjectsTable.id, removed));
  }
  if (added.length) {
    await tx
      .update(mojiMoriSubjectsTable)
      .set({
        amalgamationSubjectIds: sql`array_append(${mojiMoriSubjectsTable.amalgamationSubjectIds}, ${vocabId}::int)`,
        updatedAt: new Date(),
      })
      .where(
        and(
          inArray(mojiMoriSubjectsTable.id, added),
          sql`not (${vocabId}::int = any(${mojiMoriSubjectsTable.amalgamationSubjectIds}))`,
        ),
      );
  }
}

function catalogFields(input: VocabularyInput) {
  return {
    characters: input.characters,
    slug: input.slug,
    level: input.level,
    lessonPosition: input.lessonPosition,
    meanings: input.meanings,
    auxiliaryMeanings: input.auxiliaryMeanings,
    readings: input.readings,
    partsOfSpeech: input.partsOfSpeech,
    meaningMnemonic: input.meaningMnemonic,
    meaningHint: input.meaningHint,
    readingMnemonic: input.readingMnemonic,
    readingHint: input.readingHint,
    contextSentences: input.contextSentences,
  };
}

async function loadVocabulary(exec: Executor, id: number) {
  const [row] = await exec
    .select()
    .from(mojiMoriSubjectsTable)
    .where(and(eq(mojiMoriSubjectsTable.id, id), eq(mojiMoriSubjectsTable.objectType, VOCAB)))
    .limit(1);
  return row ?? null;
}

async function detail(exec: Executor, row: typeof mojiMoriSubjectsTable.$inferSelect) {
  const components = row.componentSubjectIds.length
    ? await exec
        .select({
          id: mojiMoriSubjectsTable.id,
          characters: mojiMoriSubjectsTable.characters,
          level: mojiMoriSubjectsTable.level,
          meanings: mojiMoriSubjectsTable.meanings,
          readings: mojiMoriSubjectsTable.readings,
        })
        .from(mojiMoriSubjectsTable)
        .where(inArray(mojiMoriSubjectsTable.id, row.componentSubjectIds))
    : [];
  const byId = new Map(components.map((item) => [item.id, item]));
  return {
    ...row,
    hiddenAt: row.hiddenAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    components: row.componentSubjectIds.flatMap((id) => {
      const item = byId.get(id);
      if (!item) return [];
      return [
        {
          id: item.id,
          characters: item.characters,
          level: item.level,
          primaryMeaning: primaryOf(item.meanings)?.meaning ?? "",
          primaryReading: primaryOf(item.readings)?.reading ?? "",
        },
      ];
    }),
  };
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

router.get("/mojimori/admin/vocabulary", async (req, res, next) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const level = positiveInt(req.query.level);
    const page = positiveInt(req.query.page) ?? 1;
    const pageSize = Math.min(MAX_PAGE_SIZE, positiveInt(req.query.pageSize) ?? DEFAULT_PAGE_SIZE);

    const filters: (SQL | undefined)[] = [eq(mojiMoriSubjectsTable.objectType, VOCAB)];
    if (level) filters.push(eq(mojiMoriSubjectsTable.level, level));
    if (q) {
      const pattern = `%${escapeLike(q)}%`;
      filters.push(
        or(
          sql`${mojiMoriSubjectsTable.characters} ilike ${pattern}`,
          sql`${mojiMoriSubjectsTable.slug} ilike ${pattern}`,
          sql`${mojiMoriSubjectsTable.meanings}::text ilike ${pattern}`,
          sql`${mojiMoriSubjectsTable.readings}::text ilike ${pattern}`,
          /^\d+$/.test(q) ? eq(mojiMoriSubjectsTable.id, Number(q)) : undefined,
        ),
      );
    }
    const where = and(...filters);

    const [rows, [count]] = await Promise.all([
      db
        .select({
          id: mojiMoriSubjectsTable.id,
          characters: mojiMoriSubjectsTable.characters,
          level: mojiMoriSubjectsTable.level,
          meanings: mojiMoriSubjectsTable.meanings,
          readings: mojiMoriSubjectsTable.readings,
          partsOfSpeech: mojiMoriSubjectsTable.partsOfSpeech,
          lessonPosition: mojiMoriSubjectsTable.lessonPosition,
          updatedAt: mojiMoriSubjectsTable.updatedAt,
        })
        .from(mojiMoriSubjectsTable)
        .where(where)
        .orderBy(
          asc(mojiMoriSubjectsTable.level),
          asc(mojiMoriSubjectsTable.lessonPosition),
          asc(mojiMoriSubjectsTable.id),
        )
        .limit(pageSize)
        .offset((page - 1) * pageSize),
      db
        .select({ total: sql<number>`count(*)::int` })
        .from(mojiMoriSubjectsTable)
        .where(where),
    ]);

    res.json({
      items: rows.map((row) => ({
        id: row.id,
        characters: row.characters,
        level: row.level,
        primaryMeaning: primaryOf(row.meanings)?.meaning ?? "",
        otherMeanings: row.meanings.filter((m) => !m.primary).map((m) => m.meaning),
        primaryReading: primaryOf(row.readings)?.reading ?? "",
        partsOfSpeech: row.partsOfSpeech,
        lessonPosition: row.lessonPosition,
        updatedAt: row.updatedAt.toISOString(),
      })),
      total: Number(count?.total ?? 0),
      page,
      pageSize,
    });
  } catch (err) {
    next(err);
  }
});

/** Live check for the form: which kanji of a word exist as cards. */
router.get("/mojimori/admin/kanji-check", async (req, res, next) => {
  try {
    const characters = typeof req.query.characters === "string" ? req.query.characters.trim() : "";
    const { found, missing } = await kanjiFor(db, characters);
    const exceptId = positiveInt(req.query.exceptId) ?? undefined;
    const duplicateId = characters ? await duplicateOf(db, characters, exceptId) : null;
    res.json({ kanji: found, missing, duplicateId });
  } catch (err) {
    next(err);
  }
});

router.get("/mojimori/admin/vocabulary/:id", async (req, res, next) => {
  try {
    const id = positiveInt(req.params.id);
    const row = id ? await loadVocabulary(db, id) : null;
    if (!row) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json(await detail(db, row));
  } catch (err) {
    next(err);
  }
});

router.post("/mojimori/admin/vocabulary", async (req, res, next) => {
  try {
    const parsed = parseVocabularyInput(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const input = parsed.value;
    const created = await db.transaction(async (tx) => {
      const { found, missing } = await kanjiFor(tx, input.characters);
      if (missing.length) throw new HttpError(400, missingMessage(missing), { missing });
      const duplicateId = await duplicateOf(tx, input.characters);
      if (duplicateId) {
        throw new HttpError(409, `${input.characters} already exists`, { duplicateId });
      }
      await tx.execute(sql`select pg_advisory_xact_lock(${NEW_ID_LOCK})`);
      const [{ maxId }] = await tx
        .select({ maxId: sql<number>`coalesce(max(${mojiMoriSubjectsTable.id}), 0)::int` })
        .from(mojiMoriSubjectsTable);
      const id = Number(maxId) + 1;
      const componentIds = found.map((item) => item.id);
      const [row] = await tx
        .insert(mojiMoriSubjectsTable)
        .values({ id, objectType: VOCAB, ...catalogFields(input), componentSubjectIds: componentIds })
        .returning();
      await relinkKanji(tx, id, [], componentIds);
      return detail(tx, row);
    });
    res.status(201).json(created);
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, ...err.extra });
      return;
    }
    next(err);
  }
});

router.put("/mojimori/admin/vocabulary/:id", async (req, res, next) => {
  try {
    const id = positiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: "Invalid id" });
      return;
    }
    const parsed = parseVocabularyInput(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const input = parsed.value;
    const updated = await db.transaction(async (tx) => {
      const current = await loadVocabulary(tx, id);
      if (!current) throw new HttpError(404, "Not found");
      const { found, missing } = await kanjiFor(tx, input.characters);
      if (missing.length) throw new HttpError(400, missingMessage(missing), { missing });
      const duplicateId = await duplicateOf(tx, input.characters, id);
      if (duplicateId) {
        throw new HttpError(409, `${input.characters} already exists`, { duplicateId });
      }
      const componentIds = found.map((item) => item.id);
      const [row] = await tx
        .update(mojiMoriSubjectsTable)
        .set({
          ...catalogFields(input),
          componentSubjectIds: componentIds,
          pronunciationAudios: keepAudiosForReadings(current.pronunciationAudios, input.readings),
          updatedAt: new Date(),
        })
        .where(eq(mojiMoriSubjectsTable.id, id))
        .returning();
      await relinkKanji(tx, id, current.componentSubjectIds, componentIds);
      return detail(tx, row);
    });
    res.json(updated);
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, ...err.extra });
      return;
    }
    next(err);
  }
});

router.delete("/mojimori/admin/vocabulary/:id", async (req, res, next) => {
  try {
    const id = positiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: "Invalid id" });
      return;
    }
    const deleted = await db.transaction(async (tx) => {
      const current = await loadVocabulary(tx, id);
      if (!current) return false;
      // Drop every link to this card; user progress, reviews and bookmarks cascade.
      await tx
        .update(mojiMoriSubjectsTable)
        .set({
          componentSubjectIds: sql`array_remove(${mojiMoriSubjectsTable.componentSubjectIds}, ${id}::int)`,
          amalgamationSubjectIds: sql`array_remove(${mojiMoriSubjectsTable.amalgamationSubjectIds}, ${id}::int)`,
          visuallySimilarSubjectIds: sql`array_remove(${mojiMoriSubjectsTable.visuallySimilarSubjectIds}, ${id}::int)`,
          updatedAt: new Date(),
        })
        .where(
          or(
            sql`${id}::int = any(${mojiMoriSubjectsTable.componentSubjectIds})`,
            sql`${id}::int = any(${mojiMoriSubjectsTable.amalgamationSubjectIds})`,
            sql`${id}::int = any(${mojiMoriSubjectsTable.visuallySimilarSubjectIds})`,
          ),
        );
      await tx.delete(mojiMoriSubjectsTable).where(eq(mojiMoriSubjectsTable.id, id));
      return true;
    });
    if (!deleted) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

export default router;

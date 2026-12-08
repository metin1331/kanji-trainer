import { db, mojiMoriProgressTable } from "@workspace/db";
import { and, eq, gte, inArray, isNull, lte, or } from "drizzle-orm";
import { setMojiMoriStage } from "./mojiMoriProgress";
import { COMPLETED_STAGE } from "./mojiMoriUnlock";

/** Progress fields a manual stage change touches, so it can be put back exactly. */
export type StageSnapshot = {
  subjectId: number;
  /** null: the subject had no progress row before the change. */
  row: {
    srsStage: number;
    unlockedAt: string | null;
    startedAt: string | null;
    passedAt: string | null;
    burnedAt: string | null;
    availableAt: string | null;
    incorrectCount: number;
  } | null;
};

export type StageChange = { delta: 1 } | { srsStage: number };

const MAX_IDS = 500;

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function date(value: unknown): Date | null {
  if (typeof value !== "string" || !value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** Subjects currently due for review (same filter as the review queue). */
export async function dueReviewIds(userId: number): Promise<number[]> {
  const now = new Date();
  const rows = await db
    .select({ id: mojiMoriProgressTable.subjectId })
    .from(mojiMoriProgressTable)
    .where(
      and(
        eq(mojiMoriProgressTable.userId, userId),
        gte(mojiMoriProgressTable.srsStage, 1),
        lte(mojiMoriProgressTable.srsStage, COMPLETED_STAGE - 1),
        or(isNull(mojiMoriProgressTable.availableAt), lte(mojiMoriProgressTable.availableAt, now)),
      ),
    );
  return rows.map((row) => row.id);
}

/**
 * Move each subject one stage up (or to a fixed stage) and return what each
 * progress row looked like before, for restoreStages.
 */
export async function changeStages(
  userId: number,
  ids: number[],
  change: StageChange,
): Promise<StageSnapshot[]> {
  const unique = [...new Set(ids)].slice(0, MAX_IDS);
  if (unique.length === 0) return [];
  const rows = await db
    .select()
    .from(mojiMoriProgressTable)
    .where(
      and(
        eq(mojiMoriProgressTable.userId, userId),
        inArray(mojiMoriProgressTable.subjectId, unique),
      ),
    );
  const byId = new Map(rows.map((row) => [row.subjectId, row]));
  const snapshots: StageSnapshot[] = [];
  for (const subjectId of unique) {
    const row = byId.get(subjectId);
    const current = row?.srsStage ?? 0;
    const target = "delta" in change ? current + change.delta : change.srsStage;
    if (target < 1 || target > COMPLETED_STAGE || target === current) continue;
    snapshots.push({
      subjectId,
      row: row
        ? {
            srsStage: row.srsStage,
            unlockedAt: iso(row.unlockedAt),
            startedAt: iso(row.startedAt),
            passedAt: iso(row.passedAt),
            burnedAt: iso(row.burnedAt),
            availableAt: iso(row.availableAt),
            incorrectCount: row.incorrectCount,
          }
        : null,
    });
    await setMojiMoriStage(userId, subjectId, target);
  }
  return snapshots;
}

export function parseSnapshots(value: unknown): StageSnapshot[] | null {
  if (!Array.isArray(value) || value.length > MAX_IDS) return null;
  const out: StageSnapshot[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const { subjectId, row } = item as { subjectId?: unknown; row?: unknown };
    if (!Number.isInteger(subjectId) || (subjectId as number) <= 0) return null;
    if (row === null) {
      out.push({ subjectId: subjectId as number, row: null });
      continue;
    }
    if (!row || typeof row !== "object") return null;
    const r = row as Record<string, unknown>;
    const stage = Number(r.srsStage);
    const incorrect = Number(r.incorrectCount ?? 0);
    if (!Number.isInteger(stage) || stage < 0 || stage > COMPLETED_STAGE) return null;
    if (!Number.isInteger(incorrect) || incorrect < 0) return null;
    out.push({
      subjectId: subjectId as number,
      row: {
        srsStage: stage,
        unlockedAt: iso(date(r.unlockedAt)),
        startedAt: iso(date(r.startedAt)),
        passedAt: iso(date(r.passedAt)),
        burnedAt: iso(date(r.burnedAt)),
        availableAt: iso(date(r.availableAt)),
        incorrectCount: incorrect,
      },
    });
  }
  return out;
}

/** Put progress rows back to the state changeStages recorded. */
export async function restoreStages(userId: number, snapshots: StageSnapshot[]) {
  await db.transaction(async (tx) => {
    for (const { subjectId, row } of snapshots) {
      const where = and(
        eq(mojiMoriProgressTable.userId, userId),
        eq(mojiMoriProgressTable.subjectId, subjectId),
      );
      if (!row) {
        await tx.delete(mojiMoriProgressTable).where(where);
        continue;
      }
      await tx
        .update(mojiMoriProgressTable)
        .set({
          srsStage: row.srsStage,
          unlockedAt: date(row.unlockedAt),
          startedAt: date(row.startedAt),
          passedAt: date(row.passedAt),
          burnedAt: date(row.burnedAt),
          availableAt: date(row.availableAt),
          incorrectCount: row.incorrectCount,
        })
        .where(where);
    }
  });
}

/** Combined meaning + reading answers per subject: [correct, total]. */
export async function answerTotals(
  userId: number,
  ids: number[],
): Promise<Record<number, [number, number]>> {
  if (ids.length === 0) return {};
  const rows = await db
    .select({
      id: mojiMoriProgressTable.subjectId,
      meaningCorrect: mojiMoriProgressTable.meaningCorrect,
      meaningIncorrect: mojiMoriProgressTable.meaningIncorrect,
      readingCorrect: mojiMoriProgressTable.readingCorrect,
      readingIncorrect: mojiMoriProgressTable.readingIncorrect,
    })
    .from(mojiMoriProgressTable)
    .where(
      and(
        eq(mojiMoriProgressTable.userId, userId),
        inArray(mojiMoriProgressTable.subjectId, [...new Set(ids)]),
      ),
    );
  const out: Record<number, [number, number]> = {};
  for (const row of rows) {
    const correct = row.meaningCorrect + row.readingCorrect;
    out[row.id] = [correct, correct + row.meaningIncorrect + row.readingIncorrect];
  }
  return out;
}

import {
  db,
  mojiMoriOpenPromptsTable,
  mojiMoriProgressTable,
  mojiMoriPromptReceiptsTable,
  mojiMoriReviewCheckpointsTable,
  mojiMoriReviewUndoTable,
  mojiMoriReviewsTable,
  mojiMoriBookmarksTable,
  mojiMoriSubjectsTable,
  mojiMoriUsersTable,
  type MojiMoriCheckpointTask,
} from "@workspace/db";
import { and, asc, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import {
  applyWordGrade,
  assessWordAnswer,
  availableAfter,
  checkPrompt,
  compositionKanji,
  gradeAnswers,
  nextStageOnCorrect,
  nextStageOnWrong,
  normalizeReading,
  promptsFor,
  wordAnswerCorrect,
  type GradeResult,
  type WordPeer,
} from "./mojiMoriSrs";
import { COMPLETED_STAGE, UNLOCK_THRESHOLD } from "./mojiMoriUnlock";
import {
  acceptOutcome,
  completionDecision,
  isReviewPrompt,
  reconcileCheckpointTasks,
  requiredReviewPrompts,
  taskKey,
  type ReviewPrompt,
} from "./mojiMoriReviewProgress";
import {
  ensureMojiMoriUser,
  maybeLevelUp,
  progressBySubjectId,
  progressView,
  refreshDependents,
  unlockContextFor,
} from "./mojiMoriProgress";

export type StudyKind = "lesson" | "review" | "extra";
export type ExtraMode = "recent-lessons" | "recent-mistakes" | "cooked" | "bookmarks" | "leeches";

const LEECH_WRONGS = 3;
export type ReviewOrder = "shuffled" | "apprentice" | "lower-stage" | "lower-level";

type SubjectRow = typeof mojiMoriSubjectsTable.$inferSelect;
const TYPE_RANK: Record<string, number> = { radical: 0, kanji: 1, vocabulary: 2 };

function startOfDay(date = new Date()): Date {
  const next = new Date(date);
  next.setHours(0, 0, 0, 0);
  return next;
}

function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

function dateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

const VOICE_PREFERENCES = [
  "female_only",
  "male_only",
  "female_preferred",
  "male_preferred",
  "random",
] as const;

type VoicePreference = (typeof VOICE_PREFERENCES)[number];

function voiceOf(value: string | null | undefined): VoicePreference {
  return VOICE_PREFERENCES.includes(value as VoicePreference) ? (value as VoicePreference) : "random";
}

function readInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Math.trunc(Number(value));
  }
  return null;
}

function readBool(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
}

export async function studySettings(userId: number) {
  await ensureMojiMoriUser(userId);
  const [row] = await db
    .select({
      lessonBatchSize: mojiMoriUsersTable.lessonBatchSize,
      dailyLessonCap: mojiMoriUsersTable.dailyLessonCap,
      interleaveLessons: mojiMoriUsersTable.interleaveLessons,
      reviewOrder: mojiMoriUsersTable.reviewOrder,
      showSrsIndicator: mojiMoriUsersTable.showSrsIndicator,
      preferredVoice: mojiMoriUsersTable.preferredVoice,
      lessonsAutoplay: mojiMoriUsersTable.lessonsAutoplay,
      reviewsAutoplay: mojiMoriUsersTable.reviewsAutoplay,
      extraStudyAutoplay: mojiMoriUsersTable.extraStudyAutoplay,
      drawingCardsLast: mojiMoriUsersTable.drawingCardsLast,
      level: mojiMoriUsersTable.level,
    })
    .from(mojiMoriUsersTable)
    .where(eq(mojiMoriUsersTable.userId, userId))
    .limit(1);
  const [counted] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(mojiMoriSubjectsTable)
    .where(isNull(mojiMoriSubjectsTable.hiddenAt));
  const order = row?.reviewOrder;
  const reviewOrder: ReviewOrder =
    order === "apprentice" || order === "lower-stage" || order === "lower-level"
      ? order
      : "shuffled";
  return {
    level: row?.level ?? 1,
    lessonBatchSize: clamp(row?.lessonBatchSize ?? 5, 3, 10),
    dailyLessonCap: clamp(row?.dailyLessonCap ?? 10, 0, 100),
    interleaveLessons: row?.interleaveLessons ?? true,
    reviewOrder,
    showSrsIndicator: row?.showSrsIndicator ?? true,
    preferredVoice: voiceOf(row?.preferredVoice),
    lessonsAutoplay: row?.lessonsAutoplay ?? false,
    reviewsAutoplay: row?.reviewsAutoplay ?? false,
    extraStudyAutoplay: row?.extraStudyAutoplay ?? false,
    drawingCardsLast: row?.drawingCardsLast ?? false,
    itemCount: Number(counted?.count ?? 0),
  };
}

export async function updateStudySettings(userId: number, patch: Record<string, unknown>) {
  await ensureMojiMoriUser(userId);
  const next: {
    lessonBatchSize?: number;
    dailyLessonCap?: number;
    interleaveLessons?: boolean;
    reviewOrder?: string;
    showSrsIndicator?: boolean;
    preferredVoice?: VoicePreference;
    lessonsAutoplay?: boolean;
    reviewsAutoplay?: boolean;
    extraStudyAutoplay?: boolean;
    drawingCardsLast?: boolean;
  } = {};
  const batch = readInt(patch.lessonBatchSize);
  const cap = readInt(patch.dailyLessonCap);
  const interleave = readBool(patch.interleaveLessons);
  const showSrs = readBool(patch.showSrsIndicator);
  const lessonsAutoplay = readBool(patch.lessonsAutoplay);
  const reviewsAutoplay = readBool(patch.reviewsAutoplay);
  const extraStudyAutoplay = readBool(patch.extraStudyAutoplay);
  const drawingCardsLast = readBool(patch.drawingCardsLast);
  if (batch != null) next.lessonBatchSize = clamp(batch, 3, 10);
  if (cap != null) next.dailyLessonCap = clamp(cap, 0, 100);
  if (interleave != null) next.interleaveLessons = interleave;
  if (showSrs != null) next.showSrsIndicator = showSrs;
  if (lessonsAutoplay != null) next.lessonsAutoplay = lessonsAutoplay;
  if (reviewsAutoplay != null) next.reviewsAutoplay = reviewsAutoplay;
  if (extraStudyAutoplay != null) next.extraStudyAutoplay = extraStudyAutoplay;
  if (drawingCardsLast != null) next.drawingCardsLast = drawingCardsLast;
  if (
    patch.reviewOrder === "shuffled" ||
    patch.reviewOrder === "apprentice" ||
    patch.reviewOrder === "lower-stage" ||
    patch.reviewOrder === "lower-level"
  ) {
    next.reviewOrder = patch.reviewOrder;
  }
  const voice = voiceOf(typeof patch.preferredVoice === "string" ? patch.preferredVoice : undefined);
  if (typeof patch.preferredVoice === "string" && voice === patch.preferredVoice) {
    next.preferredVoice = voice;
  }
  if (Object.keys(next).length > 0) {
    await db.update(mojiMoriUsersTable).set(next).where(eq(mojiMoriUsersTable.userId, userId));
  }
  return studySettings(userId);
}

async function lessonsDoneToday(userId: number): Promise<number> {
  const [row] = await db
    .select({
      count: sql<number>`count(distinct ${mojiMoriReviewsTable.subjectId})::int`,
    })
    .from(mojiMoriReviewsTable)
    .where(
      and(
        eq(mojiMoriReviewsTable.userId, userId),
        eq(mojiMoriReviewsTable.kind, "lesson"),
        eq(mojiMoriReviewsTable.correct, true),
        gte(mojiMoriReviewsTable.createdAt, startOfDay()),
      ),
    );
  return Number(row?.count ?? 0);
}

async function lessonCandidates(userId: number, userLevel: number) {
  const subjects = await db
    .select({
      id: mojiMoriSubjectsTable.id,
      objectType: mojiMoriSubjectsTable.objectType,
      level: mojiMoriSubjectsTable.level,
      componentSubjectIds: mojiMoriSubjectsTable.componentSubjectIds,
      lessonPosition: mojiMoriSubjectsTable.lessonPosition,
    })
    .from(mojiMoriSubjectsTable)
    .where(lte(mojiMoriSubjectsTable.level, userLevel));
  const context = await unlockContextFor(userId, subjects);
  return subjects
    .filter((subject) => {
      const view = progressView(
        subject,
        context.userLevel,
        context.catalog,
        context.stageOf,
        context.progress.get(subject.id),
      );
      return view.status === "lessons";
    })
    .sort(
      (a, b) =>
        a.level - b.level ||
        (TYPE_RANK[a.objectType] ?? 9) - (TYPE_RANK[b.objectType] ?? 9) ||
        a.lessonPosition - b.lessonPosition ||
        a.id - b.id,
    );
}

function interleave<T extends { objectType: string }>(items: T[]): T[] {
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const list = buckets.get(item.objectType) ?? [];
    list.push(item);
    buckets.set(item.objectType, list);
  }
  const mixed: T[] = [];
  let pending = items.length;
  while (pending > 0) {
    for (const type of ["radical", "kanji", "vocabulary"]) {
      const next = buckets.get(type)?.shift();
      if (!next) continue;
      mixed.push(next);
      pending -= 1;
    }
  }
  return mixed;
}

function lessonCard(row: SubjectRow) {
  return {
    id: row.id,
    objectType: row.objectType,
    level: row.level,
    characters: row.characters,
    characterImages: row.characterImages,
    meanings: row.meanings,
    readings: row.readings,
    meaningMnemonic: row.meaningMnemonic,
    meaningHint: row.meaningHint,
    readingMnemonic: row.readingMnemonic,
    readingHint: row.readingHint,
    contextSentences: row.contextSentences,
    prompts: promptsFor(row.objectType),
    gradeKey: gradeKeyFor(row, [], [], []),
  };
}

type QuizSource = {
  id: number;
  objectType: string;
  level: number;
  characters: string | null;
  characterImages: SubjectRow["characterImages"];
  pronunciationAudios?: SubjectRow["pronunciationAudios"];
  srsStage: number;
  componentSubjectIds?: number[];
  meanings?: SubjectRow["meanings"];
  readings?: SubjectRow["readings"];
  auxiliaryMeanings?: SubjectRow["auxiliaryMeanings"];
  incorrectCount?: number;
};

function quizCard(row: QuizSource, wordKanji: string[]) {
  const prompts = promptsFor(row.objectType);
  const withWord = row.objectType === "vocabulary" && wordKanji.length > 0;
  return {
    id: row.id,
    objectType: row.objectType,
    level: row.level,
    characters: row.characters,
    characterImages: row.characterImages,
    pronunciationAudios: row.pronunciationAudios ?? [],
    srsStage: row.srsStage,
    prompts: withWord ? [...prompts, "word" as const] : prompts,
    wordKanji: withWord ? wordKanji : [],
    wordReading: withWord ? primaryReading(row.readings ?? []) : "",
    wordMeaning: withWord ? primaryMeaning(row.meanings ?? []) : "",
    gradeKey: gradeKeyFor(row, withWord ? wordKanji : [], [], []),
  };
}

function gradeKeyFor(
  row: {
    characters: string | null;
    meanings?: SubjectRow["meanings"];
    readings?: SubjectRow["readings"];
    auxiliaryMeanings?: SubjectRow["auxiliaryMeanings"];
    incorrectCount?: number;
  },
  wordKanji: string[],
  componentReadings: SubjectRow["readings"],
  peers: WordPeer[],
  componentMeanings: SubjectRow["meanings"] = [],
) {
  return {
    meanings: row.meanings ?? [],
    readings: row.readings ?? [],
    auxiliaryMeanings: row.auxiliaryMeanings ?? [],
    componentReadings,
    componentMeanings,
    wordKanji,
    characters: row.characters,
    peers,
    incorrectCount: row.incorrectCount ?? 0,
  };
}

async function componentLookup(ids: number[]) {
  const unique = [...new Set(ids)];
  if (unique.length === 0) {
    return new Map<
      number,
      {
        objectType: string;
        characters: string | null;
        readings: SubjectRow["readings"];
        meanings: SubjectRow["meanings"];
      }
    >();
  }
  const rows = await db
    .select({
      id: mojiMoriSubjectsTable.id,
      objectType: mojiMoriSubjectsTable.objectType,
      characters: mojiMoriSubjectsTable.characters,
      readings: mojiMoriSubjectsTable.readings,
      meanings: mojiMoriSubjectsTable.meanings,
    })
    .from(mojiMoriSubjectsTable)
    .where(inArray(mojiMoriSubjectsTable.id, unique));
  return new Map(rows.map((row) => [row.id, row]));
}

function componentKanjiReadings(
  ids: number[],
  lookup: Awaited<ReturnType<typeof componentLookup>>,
): SubjectRow["readings"] {
  const readings: SubjectRow["readings"] = [];
  for (const id of ids) {
    const part = lookup.get(id);
    if (part?.objectType === "kanji") readings.push(...part.readings);
  }
  return readings;
}

function componentRadicalMeanings(
  ids: number[],
  lookup: Awaited<ReturnType<typeof componentLookup>>,
): SubjectRow["meanings"] {
  const meanings: SubjectRow["meanings"] = [];
  for (const id of ids) {
    const part = lookup.get(id);
    if (part?.objectType === "radical") meanings.push(...part.meanings);
  }
  return meanings;
}

async function quizCards(rows: QuizSource[]) {
  const lookup = await componentLookup(rows.flatMap((row) => row.componentSubjectIds ?? []));
  const peers = await peersBySubject(
    rows.flatMap((row) =>
      row.objectType === "vocabulary" && row.readings
        ? [
            {
              id: row.id,
              characters: row.characters,
              meanings: row.meanings ?? [],
              auxiliaryMeanings: row.auxiliaryMeanings ?? [],
              readings: row.readings,
              componentSubjectIds: row.componentSubjectIds ?? [],
            },
          ]
        : [],
    ),
  );
  return rows.map((row) => {
    const ids = row.componentSubjectIds ?? [];
    const wordKanji = compositionKanji(ids, (id) => lookup.get(id));
    const card = quizCard(row, wordKanji);
    return {
      ...card,
      gradeKey: gradeKeyFor(
        row,
        card.wordKanji,
        componentKanjiReadings(ids, lookup),
        peers.get(row.id) ?? [],
        componentRadicalMeanings(ids, lookup),
      ),
    };
  });
}

export async function checkStudyAnswer(
  subjectId: number,
  prompt: "meaning" | "reading",
  answer: string,
) {
  const [subject] = await db
    .select()
    .from(mojiMoriSubjectsTable)
    .where(eq(mojiMoriSubjectsTable.id, subjectId))
    .limit(1);
  if (!subject) throw new Error("Not found");
  const components =
    subject.componentSubjectIds.length > 0
      ? await db
          .select({
            objectType: mojiMoriSubjectsTable.objectType,
            readings: mojiMoriSubjectsTable.readings,
            meanings: mojiMoriSubjectsTable.meanings,
          })
          .from(mojiMoriSubjectsTable)
          .where(inArray(mojiMoriSubjectsTable.id, subject.componentSubjectIds))
      : [];
  const componentReadings =
    subject.objectType === "vocabulary"
      ? components.filter((row) => row.objectType === "kanji").flatMap((row) => row.readings)
      : [];
  const componentMeanings =
    subject.objectType === "kanji"
      ? components.filter((row) => row.objectType === "radical").flatMap((row) => row.meanings)
      : [];
  return checkPrompt(
    subject.objectType,
    subject.meanings,
    subject.readings,
    prompt,
    answer,
    componentReadings,
    subject.auxiliaryMeanings,
    componentMeanings,
  );
}

function acceptedReadingKeys(readings: SubjectRow["readings"]): string[] {
  return [
    ...new Set(
      readings
        .filter((item) => item.acceptedAnswer)
        .map((item) => normalizeReading(item.reading))
        .filter(Boolean),
    ),
  ];
}

type PeerSource = {
  id: number;
  characters: string | null;
  meanings: SubjectRow["meanings"];
  auxiliaryMeanings: SubjectRow["auxiliaryMeanings"];
  readings: SubjectRow["readings"];
  componentSubjectIds: number[];
};

async function peersBySubject(subjects: PeerSource[]): Promise<Map<number, WordPeer[]>> {
  const wanted = new Map<number, string[]>();
  const keys = new Set<string>();
  for (const subject of subjects) {
    const list = acceptedReadingKeys(subject.readings);
    wanted.set(subject.id, list);
    for (const key of list) keys.add(key);
  }
  const keyList = [...keys];
  const found = new Map<number, PeerSource>();
  for (let index = 0; index < keyList.length; index += 25) {
    const chunk = keyList.slice(index, index + 25);
    const filters = chunk.map(
      (key) =>
        sql`${mojiMoriSubjectsTable.readings}::text ilike ${"%" + key.replace(/[%_\\]/g, "") + "%"}`,
    );
    const rows = await db
      .select({
        id: mojiMoriSubjectsTable.id,
        characters: mojiMoriSubjectsTable.characters,
        meanings: mojiMoriSubjectsTable.meanings,
        auxiliaryMeanings: mojiMoriSubjectsTable.auxiliaryMeanings,
        readings: mojiMoriSubjectsTable.readings,
        componentSubjectIds: mojiMoriSubjectsTable.componentSubjectIds,
      })
      .from(mojiMoriSubjectsTable)
      .where(
        and(
          eq(mojiMoriSubjectsTable.objectType, "vocabulary"),
          filters.length === 1 ? filters[0]! : or(...filters),
        ),
      );
    for (const row of rows) found.set(row.id, row);
  }
  const lookup = await componentLookup([...found.values()].flatMap((row) => row.componentSubjectIds));
  const prepared = [...found.values()].map((row) => ({
    id: row.id,
    keys: acceptedReadingKeys(row.readings),
    peer: {
      meanings: row.meanings,
      auxiliary: row.auxiliaryMeanings,
      kanji: compositionKanji(row.componentSubjectIds, (id) => lookup.get(id)).join(""),
      characters: row.characters,
    } satisfies WordPeer,
  }));
  const result = new Map<number, WordPeer[]>();
  for (const subject of subjects) {
    const mine = new Set(wanted.get(subject.id) ?? []);
    result.set(
      subject.id,
      prepared.flatMap((row) =>
        row.id !== subject.id && row.keys.some((key) => mine.has(key)) ? [row.peer] : [],
      ),
    );
  }
  return result;
}

async function readingPeers(subject: SubjectRow): Promise<WordPeer[]> {
  const map = await peersBySubject([subject]);
  return map.get(subject.id) ?? [];
}

export async function checkWordAnswer(
  subjectId: number,
  method: "meaning" | "kanji",
  answer: string,
) {
  const [subject] = await db
    .select()
    .from(mojiMoriSubjectsTable)
    .where(eq(mojiMoriSubjectsTable.id, subjectId))
    .limit(1);
  if (!subject) throw new Error("Not found");
  const empty = {
    correct: false,
    homophone: false,
    shake: false,
    wantedType: null,
    multipleMeanings: false,
    multipleReadings: false,
    lenient: false,
    exception: null,
  };
  if (subject.objectType !== "vocabulary") return empty;
  const lookup = await componentLookup(subject.componentSubjectIds);
  const kanji = compositionKanji(subject.componentSubjectIds, (id) => lookup.get(id)).join("");
  if (!kanji) return empty;
  const verdict = assessWordAnswer({
    method,
    answer,
    meanings: subject.meanings,
    auxiliary: subject.auxiliaryMeanings,
    kanji,
    characters: subject.characters,
    peers: await readingPeers(subject),
  });
  return {
    ...empty,
    correct: verdict.correct,
    homophone: verdict.homophone && !verdict.correct,
    lenient: verdict.lenient,
  };
}

function primaryMeaning(meanings: SubjectRow["meanings"]): string {
  const row = meanings.find((item) => item.primary) ?? meanings[0];
  return row?.meaning ?? "";
}

function primaryReading(readings: SubjectRow["readings"]): string {
  const row = readings.find((item) => item.primary) ?? readings[0];
  return row?.reading ?? "";
}

function firstImage(images: SubjectRow["characterImages"]): string | null {
  return images.find((image) => image.url)?.url ?? null;
}

export async function lessonPicker(userId: number) {
  const settings = await studySettings(userId);
  const done = await lessonsDoneToday(userId);
  const remaining =
    settings.dailyLessonCap === 0
      ? null
      : Math.max(0, settings.dailyLessonCap - done);
  const candidates = await lessonCandidates(userId, settings.level);
  const ids = candidates.map((item) => item.id);
  const rows = ids.length
    ? await db
        .select({
          id: mojiMoriSubjectsTable.id,
          characters: mojiMoriSubjectsTable.characters,
          characterImages: mojiMoriSubjectsTable.characterImages,
          meanings: mojiMoriSubjectsTable.meanings,
        })
        .from(mojiMoriSubjectsTable)
        .where(inArray(mojiMoriSubjectsTable.id, ids))
    : [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const queue = settings.interleaveLessons ? interleave(candidates) : candidates;
  return {
    available: candidates.length,
    dailyRemaining: remaining,
    batchSize: settings.lessonBatchSize,
    interleave: settings.interleaveLessons,
    queueIds: queue.map((item) => item.id),
    items: candidates.flatMap((item) => {
      const row = byId.get(item.id);
      if (!row) return [];
      return [
        {
          id: item.id,
          objectType: item.objectType,
          level: item.level,
          characters: row.characters,
          imageUrl: firstImage(row.characterImages),
          meaning: primaryMeaning(row.meanings),
        },
      ];
    }),
  };
}

export async function lessonQueue(userId: number, selectedIds?: number[]) {
  const settings = await studySettings(userId);
  const done = await lessonsDoneToday(userId);
  const remaining =
    settings.dailyLessonCap === 0
      ? Number.POSITIVE_INFINITY
      : Math.max(0, settings.dailyLessonCap - done);
  const candidates = await lessonCandidates(userId, settings.level);
  const ordered = settings.interleaveLessons ? interleave(candidates) : candidates;
  const candidateById = new Map(candidates.map((item) => [item.id, item]));
  const chosen = Boolean(selectedIds?.length);
  const pool = selectedIds?.length
    ? selectedIds.flatMap((id, index) => {
        if (selectedIds.indexOf(id) !== index) return [];
        const item = candidateById.get(id);
        return item ? [item] : [];
      })
    : ordered;
  const cap = Number.isFinite(remaining) ? remaining : pool.length;
  const size = chosen
    ? Math.min(cap, pool.length)
    : Math.min(settings.lessonBatchSize, cap, pool.length);
  const ids = pool.slice(0, Math.max(0, size)).map((item) => item.id);
  const rows = ids.length
    ? await db.select().from(mojiMoriSubjectsTable).where(inArray(mojiMoriSubjectsTable.id, ids))
    : [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const chosenRows = ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
  const lookup = await componentLookup(chosenRows.flatMap((row) => row.componentSubjectIds));
  return {
    available: candidates.length,
    dailyRemaining: Number.isFinite(remaining) ? remaining : null,
    batchSize: settings.lessonBatchSize,
    items: chosenRows.map((row) => ({
      ...lessonCard(row),
      gradeKey: gradeKeyFor(
        row,
        [],
        componentKanjiReadings(row.componentSubjectIds, lookup),
        [],
        componentRadicalMeanings(row.componentSubjectIds, lookup),
      ),
    })),
  };
}

function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

async function reviewDueRows(userId: number) {
  const now = new Date();
  return db
    .select({
      id: mojiMoriSubjectsTable.id,
      objectType: mojiMoriSubjectsTable.objectType,
      level: mojiMoriSubjectsTable.level,
      characters: mojiMoriSubjectsTable.characters,
      characterImages: mojiMoriSubjectsTable.characterImages,
      pronunciationAudios: mojiMoriSubjectsTable.pronunciationAudios,
      srsStage: mojiMoriProgressTable.srsStage,
      incorrectCount: mojiMoriProgressTable.incorrectCount,
      componentSubjectIds: mojiMoriSubjectsTable.componentSubjectIds,
      meanings: mojiMoriSubjectsTable.meanings,
      readings: mojiMoriSubjectsTable.readings,
      auxiliaryMeanings: mojiMoriSubjectsTable.auxiliaryMeanings,
    })
    .from(mojiMoriProgressTable)
    .innerJoin(
      mojiMoriSubjectsTable,
      eq(mojiMoriProgressTable.subjectId, mojiMoriSubjectsTable.id),
    )
    .where(
      and(
        eq(mojiMoriProgressTable.userId, userId),
        gte(mojiMoriProgressTable.srsStage, 1),
        lte(mojiMoriProgressTable.srsStage, COMPLETED_STAGE - 1),
        or(isNull(mojiMoriProgressTable.availableAt), lte(mojiMoriProgressTable.availableAt, now)),
      ),
    );
}

export async function reviewQueue(userId: number) {
  const settings = await studySettings(userId);
  const rows = await reviewDueRows(userId);
  const ordered =
    settings.reviewOrder === "lower-stage"
      ? [...rows].sort((a, b) => a.srsStage - b.srsStage || a.level - b.level)
      : settings.reviewOrder === "lower-level"
        ? [...rows].sort((a, b) => a.level - b.level || a.srsStage - b.srsStage)
        : settings.reviewOrder === "apprentice"
          ? [...rows].sort(
              (a, b) => Number(b.srsStage <= 4) - Number(a.srsStage <= 4) || a.srsStage - b.srsStage,
            )
          : shuffle(rows);
  const lookup = await componentLookup(ordered.flatMap((row) => row.componentSubjectIds ?? []));
  return {
    due: rows.length,
    apprenticeDue: rows.filter((row) => row.srsStage <= 4).length,
    items: ordered.map((row) => reviewOutline(row, lookup)),
  };
}

function reviewOutline(
  row: QuizSource,
  lookup: Awaited<ReturnType<typeof componentLookup>>,
) {
  const wordKanji = compositionKanji(row.componentSubjectIds ?? [], (id) => lookup.get(id));
  return { ...quizCard(row, wordKanji), partial: true as const };
}

/** Full quiz payload for the next cards in an already ordered review. */
export async function reviewCards(userId: number, ids: number[]) {
  const wanted = new Set(ids);
  const rows = (await reviewDueRows(userId)).filter((row) => wanted.has(row.id));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const ordered = ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
  return { items: await quizCards(ordered) };
}

function leechFilter(userId: number) {
  return and(
    eq(mojiMoriProgressTable.userId, userId),
    gte(mojiMoriProgressTable.srsStage, 1),
    lte(mojiMoriProgressTable.srsStage, COMPLETED_STAGE - 1),
    sql`${mojiMoriProgressTable.meaningIncorrect} + ${mojiMoriProgressTable.readingIncorrect} >= ${LEECH_WRONGS}`,
  );
}

function quizSource(
  row: SubjectRow,
  stage: number,
  incorrectCount: number,
): QuizSource {
  return {
    id: row.id,
    objectType: row.objectType,
    level: row.level,
    characters: row.characters,
    characterImages: row.characterImages,
    pronunciationAudios: row.pronunciationAudios,
    srsStage: stage,
    componentSubjectIds: row.componentSubjectIds,
    meanings: row.meanings,
    readings: row.readings,
    auxiliaryMeanings: row.auxiliaryMeanings,
    incorrectCount,
  };
}

async function sourcesInOrder(userId: number, ids: number[]): Promise<QuizSource[]> {
  if (ids.length === 0) return [];
  const rows = await db.select().from(mojiMoriSubjectsTable).where(inArray(mojiMoriSubjectsTable.id, ids));
  const progress = await progressBySubjectId(userId, ids);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.flatMap((id) => {
    const row = byId.get(id);
    if (!row) return [];
    const saved = progress.get(id);
    return [quizSource(row, saved?.srsStage ?? 0, saved?.incorrectCount ?? 0)];
  });
}

export async function extraQueue(userId: number, mode: ExtraMode) {
  if (mode === "bookmarks") {
    const marks = await db
      .select({ subjectId: mojiMoriBookmarksTable.subjectId })
      .from(mojiMoriBookmarksTable)
      .where(eq(mojiMoriBookmarksTable.userId, userId))
      .orderBy(desc(mojiMoriBookmarksTable.createdAt), desc(mojiMoriBookmarksTable.subjectId));
    return { items: await quizCards(await sourcesInOrder(userId, marks.map((mark) => mark.subjectId))) };
  }
  if (mode === "leeches") {
    const rows = await db
      .select({ id: mojiMoriProgressTable.subjectId })
      .from(mojiMoriProgressTable)
      .where(leechFilter(userId))
      .orderBy(
        desc(
          sql`${mojiMoriProgressTable.meaningIncorrect} + ${mojiMoriProgressTable.readingIncorrect}`,
        ),
        asc(mojiMoriProgressTable.subjectId),
      );
    return { items: await quizCards(await sourcesInOrder(userId, rows.map((row) => row.id))) };
  }
  if (mode === "recent-mistakes") {
    const mistakes = await recentMistakes(userId);
    const ids = mistakes.map((item) => item.subjectId);
    if (ids.length === 0) return { items: [] };
    const rows = await db.select().from(mojiMoriSubjectsTable).where(inArray(mojiMoriSubjectsTable.id, ids));
    const progress = await progressBySubjectId(userId, ids);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const sources = ids.flatMap((id) => {
      const row = byId.get(id);
      const saved = progress.get(id);
      return row
        ? [{ ...row, srsStage: saved?.srsStage ?? 0, incorrectCount: saved?.incorrectCount ?? 0 }]
        : [];
    });
    return { items: await quizCards(sources) };
  }
  const stageFilter =
    mode === "cooked"
      ? gte(mojiMoriProgressTable.srsStage, COMPLETED_STAGE)
      : and(gte(mojiMoriProgressTable.srsStage, 1), lte(mojiMoriProgressTable.srsStage, 4));
  const rows = await db
    .select({
      id: mojiMoriSubjectsTable.id,
      objectType: mojiMoriSubjectsTable.objectType,
      level: mojiMoriSubjectsTable.level,
      characters: mojiMoriSubjectsTable.characters,
      characterImages: mojiMoriSubjectsTable.characterImages,
      pronunciationAudios: mojiMoriSubjectsTable.pronunciationAudios,
      srsStage: mojiMoriProgressTable.srsStage,
      incorrectCount: mojiMoriProgressTable.incorrectCount,
      componentSubjectIds: mojiMoriSubjectsTable.componentSubjectIds,
      meanings: mojiMoriSubjectsTable.meanings,
      readings: mojiMoriSubjectsTable.readings,
      auxiliaryMeanings: mojiMoriSubjectsTable.auxiliaryMeanings,
    })
    .from(mojiMoriProgressTable)
    .innerJoin(mojiMoriSubjectsTable, eq(mojiMoriProgressTable.subjectId, mojiMoriSubjectsTable.id))
    .where(and(eq(mojiMoriProgressTable.userId, userId), stageFilter))
    .orderBy(desc(mojiMoriProgressTable.startedAt));
  return { items: await quizCards(rows) };
}

const CUSTOM_TYPES = ["radical", "kanji", "vocabulary"] as const;
const CUSTOM_MODES = ["meaning", "reading", "drawing"] as const;
const CUSTOM_POOLS = ["recent-lessons", "recent-mistakes", "bookmarks", "leeches"] as const;
const CUSTOM_SORTS = [
  "review-oldest",
  "review-newest",
  "due-soonest",
  "due-latest",
  "random",
  "accuracy-lowest",
  "accuracy-highest",
  "unlocked-newest",
  "level-asc",
  "level-desc",
] as const;

export type CustomStudyConfig = {
  types: Array<(typeof CUSTOM_TYPES)[number]>;
  modes: Array<(typeof CUSTOM_MODES)[number]>;
  pools: Array<(typeof CUSTOM_POOLS)[number]>;
  stages: number[];
  levelMin: number | null;
  levelMax: number | null;
  accuracyMin: number | null;
  accuracyMax: number | null;
  reviewMin: number | null;
  reviewMax: number | null;
  unlocked: boolean;
  neverReviewed: boolean;
  sort: (typeof CUSTOM_SORTS)[number];
  weakOnly: boolean;
  weakThreshold: number;
  dueOnly: boolean;
  excludeRecent: boolean;
  limit: number | null;
};

function optionalBound(value: unknown, min: number, max: number): number | null | undefined {
  if (value == null || value === "") return null;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) return undefined;
  return number;
}

export function parseCustomStudyConfig(body: unknown): CustomStudyConfig | null {
  if (!body || typeof body !== "object") return null;
  const raw = body as Record<string, unknown>;
  const types = Array.isArray(raw.types)
    ? [...new Set(raw.types.filter((item): item is (typeof CUSTOM_TYPES)[number] =>
        CUSTOM_TYPES.includes(item as (typeof CUSTOM_TYPES)[number]),
      ))]
    : [];
  const modes = Array.isArray(raw.modes)
    ? [...new Set(raw.modes.filter((item): item is (typeof CUSTOM_MODES)[number] =>
        CUSTOM_MODES.includes(item as (typeof CUSTOM_MODES)[number]),
      ))]
    : [];
  if (types.length === 0 || modes.length === 0) return null;
  const pools = Array.isArray(raw.pools)
    ? [...new Set(raw.pools.filter((item): item is (typeof CUSTOM_POOLS)[number] =>
        CUSTOM_POOLS.includes(item as (typeof CUSTOM_POOLS)[number]),
      ))]
    : [];
  const stages = Array.isArray(raw.stages)
    ? [...new Set(raw.stages.map(Number).filter((stage) => Number.isInteger(stage) && stage >= 1 && stage <= COMPLETED_STAGE))]
    : [];
  const levelMin = optionalBound(raw.levelMin, 1, 60);
  const levelMax = optionalBound(raw.levelMax, 1, 60);
  const accuracyMin = optionalBound(raw.accuracyMin, 0, 100);
  const accuracyMax = optionalBound(raw.accuracyMax, 0, 100);
  const reviewMin = optionalBound(raw.reviewMin, 0, 100000);
  const reviewMax = optionalBound(raw.reviewMax, 0, 100000);
  const weakThreshold = optionalBound(raw.weakThreshold, 1, 100);
  const limit = raw.limit == null ? null : optionalBound(raw.limit, 1, 500);
  const sort = CUSTOM_SORTS.includes(raw.sort as (typeof CUSTOM_SORTS)[number])
    ? (raw.sort as (typeof CUSTOM_SORTS)[number])
    : null;
  if (
    levelMin === undefined ||
    levelMax === undefined ||
    accuracyMin === undefined ||
    accuracyMax === undefined ||
    reviewMin === undefined ||
    reviewMax === undefined ||
    weakThreshold === undefined ||
    limit === undefined ||
    !sort ||
    raw.unlocked !== true
  ) {
    return null;
  }
  return {
    types,
    modes,
    pools,
    stages,
    levelMin,
    levelMax,
    accuracyMin,
    accuracyMax,
    reviewMin,
    reviewMax,
    unlocked: true,
    neverReviewed: raw.neverReviewed === true,
    sort,
    weakOnly: raw.weakOnly === true,
    weakThreshold: weakThreshold ?? 70,
    dueOnly: raw.dueOnly === true,
    excludeRecent: raw.excludeRecent === true,
    limit,
  };
}

function drawableKanji(characters: string | null): string[] {
  if (!characters) return [];
  return [...characters].filter((char) => {
    const code = char.codePointAt(0) ?? 0;
    return (code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf);
  });
}

function nullsLast(left: number | null, right: number | null, direction: 1 | -1): number {
  if (left == null && right == null) return 0;
  if (left == null) return 1;
  if (right == null) return -1;
  return (left - right) * direction;
}

export async function customQueue(userId: number, config: CustomStudyConfig) {
  const rows = await db
    .select({
      id: mojiMoriSubjectsTable.id,
      objectType: mojiMoriSubjectsTable.objectType,
      level: mojiMoriSubjectsTable.level,
      characters: mojiMoriSubjectsTable.characters,
      characterImages: mojiMoriSubjectsTable.characterImages,
      pronunciationAudios: mojiMoriSubjectsTable.pronunciationAudios,
      componentSubjectIds: mojiMoriSubjectsTable.componentSubjectIds,
      meanings: mojiMoriSubjectsTable.meanings,
      readings: mojiMoriSubjectsTable.readings,
      auxiliaryMeanings: mojiMoriSubjectsTable.auxiliaryMeanings,
      srsStage: mojiMoriProgressTable.srsStage,
      unlockedAt: mojiMoriProgressTable.unlockedAt,
      startedAt: mojiMoriProgressTable.startedAt,
      availableAt: mojiMoriProgressTable.availableAt,
      incorrectCount: mojiMoriProgressTable.incorrectCount,
      meaningCorrect: mojiMoriProgressTable.meaningCorrect,
      meaningIncorrect: mojiMoriProgressTable.meaningIncorrect,
      readingCorrect: mojiMoriProgressTable.readingCorrect,
      readingIncorrect: mojiMoriProgressTable.readingIncorrect,
    })
    .from(mojiMoriSubjectsTable)
    .innerJoin(
      mojiMoriProgressTable,
      and(
        eq(mojiMoriProgressTable.subjectId, mojiMoriSubjectsTable.id),
        eq(mojiMoriProgressTable.userId, userId),
      ),
    )
    .where(
      and(
        inArray(mojiMoriSubjectsTable.objectType, config.types),
        or(
          sql`${mojiMoriProgressTable.unlockedAt} is not null`,
          sql`${mojiMoriProgressTable.startedAt} is not null`,
          gte(mojiMoriProgressTable.srsStage, 1),
        ),
      ),
    );
  const stats = await db
    .select({
      subjectId: mojiMoriReviewsTable.subjectId,
      lastReview: sql<Date | null>`max(${mojiMoriReviewsTable.createdAt})`,
      reviewCount: sql<number>`count(*)::int`,
    })
    .from(mojiMoriReviewsTable)
    .where(
      and(
        eq(mojiMoriReviewsTable.userId, userId),
        inArray(mojiMoriReviewsTable.kind, ["review", "extra"]),
      ),
    )
    .groupBy(mojiMoriReviewsTable.subjectId);
  const bySubject = new Map(stats.map((row) => [row.subjectId, row]));
  const mistakeIds = config.pools.includes("recent-mistakes")
    ? new Set((await recentMistakes(userId)).map((item) => item.subjectId))
    : null;
  const bookmarkIds = config.pools.includes("bookmarks")
    ? new Set(
        (
          await db
            .select({ subjectId: mojiMoriBookmarksTable.subjectId })
            .from(mojiMoriBookmarksTable)
            .where(eq(mojiMoriBookmarksTable.userId, userId))
        ).map((mark) => mark.subjectId),
      )
    : null;
  const now = Date.now();
  const dayAgo = now - 24 * 60 * 60 * 1000;
  const eligible = rows.flatMap((row) => {
    const stat = bySubject.get(row.id);
    const reviewCount = Number(stat?.reviewCount ?? 0);
    const attempts =
      (row.meaningCorrect ?? 0) +
      (row.meaningIncorrect ?? 0) +
      (row.readingCorrect ?? 0) +
      (row.readingIncorrect ?? 0);
    const accuracy = attempts > 0
      ? Math.round((100 * ((row.meaningCorrect ?? 0) + (row.readingCorrect ?? 0))) / attempts)
      : null;
    const lastReview = stat?.lastReview ? new Date(stat.lastReview).getTime() : null;
    const availableAt = row.availableAt ? new Date(row.availableAt).getTime() : null;
    const unlockedAt = row.unlockedAt ? new Date(row.unlockedAt).getTime() : null;
    const stage = row.srsStage ?? 0;
    const canMean = config.modes.includes("meaning");
    const canRead = config.modes.includes("reading") && row.objectType !== "radical";
    const canDraw =
      config.modes.includes("drawing") &&
      (row.objectType === "kanji"
        ? drawableKanji(row.characters).length > 0
        : row.objectType === "vocabulary" && (row.componentSubjectIds?.length ?? 0) > 0);
    if (!canMean && !canRead && !canDraw) return [];
    if (config.pools.length > 0) {
      const wrongs = (row.meaningIncorrect ?? 0) + (row.readingIncorrect ?? 0);
      const listed = config.pools.some((pool) => {
        if (pool === "recent-lessons") return stage >= 1 && stage <= 4;
        if (pool === "leeches") return stage >= 1 && stage < COMPLETED_STAGE && wrongs >= LEECH_WRONGS;
        if (pool === "recent-mistakes") return mistakeIds?.has(row.id) === true;
        return bookmarkIds?.has(row.id) === true;
      });
      if (!listed) return [];
    }
    if (config.stages.length > 0 && !config.stages.includes(stage)) return [];
    if (config.levelMin != null && row.level < config.levelMin) return [];
    if (config.levelMax != null && row.level > config.levelMax) return [];
    if (config.neverReviewed && (reviewCount > 0 || attempts > 0)) return [];
    if ((config.accuracyMin != null || config.accuracyMax != null || config.weakOnly) && accuracy == null) {
      return [];
    }
    if (config.accuracyMin != null && (accuracy ?? 0) < config.accuracyMin) return [];
    if (config.accuracyMax != null && (accuracy ?? 0) > config.accuracyMax) return [];
    if (config.reviewMin != null && reviewCount < config.reviewMin) return [];
    if (config.reviewMax != null && reviewCount > config.reviewMax) return [];
    if (config.weakOnly && (accuracy == null || accuracy >= config.weakThreshold)) return [];
    if (config.dueOnly) {
      if (stage < 1 || stage >= COMPLETED_STAGE || availableAt == null || availableAt > now) return [];
    }
    if (config.excludeRecent && lastReview != null && lastReview > dayAgo) return [];
    return [{ row, accuracy, lastReview, availableAt, unlockedAt, reviewCount }];
  });
  const sorted = [...eligible];
  if (config.sort === "random") {
    for (let index = sorted.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(Math.random() * (index + 1));
      const current = sorted[index]!;
      sorted[index] = sorted[swap]!;
      sorted[swap] = current;
    }
  } else {
    sorted.sort((left, right) => {
      if (config.sort === "review-oldest") return nullsLast(left.lastReview, right.lastReview, 1);
      if (config.sort === "review-newest") return nullsLast(left.lastReview, right.lastReview, -1);
      if (config.sort === "due-soonest") return nullsLast(left.availableAt, right.availableAt, 1);
      if (config.sort === "due-latest") return nullsLast(left.availableAt, right.availableAt, -1);
      if (config.sort === "accuracy-lowest") return nullsLast(left.accuracy, right.accuracy, 1);
      if (config.sort === "accuracy-highest") return nullsLast(left.accuracy, right.accuracy, -1);
      if (config.sort === "unlocked-newest") return nullsLast(left.unlockedAt, right.unlockedAt, -1);
      if (config.sort === "level-desc") return right.row.level - left.row.level;
      return left.row.level - right.row.level;
    });
  }
  const picked = (config.limit == null ? sorted : sorted.slice(0, config.limit)).map((item) => ({
    ...item.row,
    srsStage: item.row.srsStage ?? 0,
    incorrectCount: item.row.incorrectCount ?? 0,
  }));
  const built = picked.length > 40 ? await quizCardsWithoutPeers(picked) : await quizCards(picked);
  const items = built.flatMap((card) => {
    const prompts: Array<"meaning" | "reading" | "word"> = [];
    if (config.modes.includes("meaning") && card.prompts.includes("meaning")) prompts.push("meaning");
    if (config.modes.includes("reading") && card.prompts.includes("reading")) prompts.push("reading");
    const drawn = drawableKanji(card.characters);
    let next = card;
    if (config.modes.includes("drawing") && card.objectType === "kanji" && drawn.length > 0) {
      const meaning = card.gradeKey.meanings.find((item) => item.primary)?.meaning ?? card.gradeKey.meanings[0]?.meaning ?? "";
      const reading = card.gradeKey.readings.find((item) => item.primary)?.reading ?? card.gradeKey.readings[0]?.reading ?? "";
      next = {
        ...card,
        wordKanji: drawn,
        wordMeaning: meaning,
        wordReading: reading,
        gradeKey: { ...card.gradeKey, wordKanji: drawn },
      };
      prompts.push("word");
    } else if (config.modes.includes("drawing") && card.prompts.includes("word") && card.wordKanji.length > 0) {
      prompts.push("word");
    }
    if (prompts.length === 0) return [];
    return [{ ...next, prompts }];
  });
  return { items };
}

async function quizCardsWithoutPeers(rows: QuizSource[]) {
  const lookup = await componentLookup(rows.flatMap((row) => row.componentSubjectIds ?? []));
  return rows.map((row) => {
    const ids = row.componentSubjectIds ?? [];
    const wordKanji = compositionKanji(ids, (id) => lookup.get(id));
    const card = quizCard(row, wordKanji);
    return {
      ...card,
      gradeKey: gradeKeyFor(
        row,
        card.wordKanji,
        componentKanjiReadings(ids, lookup),
        [],
        componentRadicalMeanings(ids, lookup),
      ),
    };
  });
}

type StudyDb = Pick<typeof db, "insert" | "update" | "delete" | "select">;

async function writeAttempts(
  userId: number,
  subjectId: number,
  kind: StudyKind,
  objectType: string,
  graded: GradeResult,
  fromStage: number,
  toStage: number,
  executor: StudyDb = db,
  asked?: { meaning: boolean; reading: boolean; word: boolean },
) {
  for (const prompt of promptsFor(objectType)) {
    if (asked && !asked[prompt]) continue;
    const correct = prompt === "meaning" ? graded.meaningCorrect === true : graded.readingCorrect === true;
    await executor.insert(mojiMoriReviewsTable).values({
      userId,
      subjectId,
      kind,
      prompt,
      correct,
      fromStage,
      toStage,
    });
    await bumpAnswerStat(userId, subjectId, prompt, correct, executor);
  }
  if (graded.wordCorrect !== null && (!asked || asked.word)) {
    await executor.insert(mojiMoriReviewsTable).values({
      userId,
      subjectId,
      kind,
      prompt: "word",
      correct: graded.wordCorrect,
      fromStage,
      toStage,
    });
  }
}

async function bumpAnswerStat(
  userId: number,
  subjectId: number,
  prompt: "meaning" | "reading",
  correct: boolean,
  executor: StudyDb = db,
) {
  const meaning = prompt === "meaning";
  const correctCol = meaning
    ? mojiMoriProgressTable.meaningCorrect
    : mojiMoriProgressTable.readingCorrect;
  const incorrectCol = meaning
    ? mojiMoriProgressTable.meaningIncorrect
    : mojiMoriProgressTable.readingIncorrect;
  const currentCol = meaning
    ? mojiMoriProgressTable.meaningCurrentStreak
    : mojiMoriProgressTable.readingCurrentStreak;
  const maxCol = meaning
    ? mojiMoriProgressTable.meaningMaxStreak
    : mojiMoriProgressTable.readingMaxStreak;
  await executor
    .update(mojiMoriProgressTable)
    .set(
      correct
        ? {
            [meaning ? "meaningCorrect" : "readingCorrect"]: sql`${correctCol} + 1`,
            [meaning ? "meaningCurrentStreak" : "readingCurrentStreak"]: sql`${currentCol} + 1`,
            [meaning ? "meaningMaxStreak" : "readingMaxStreak"]: sql`greatest(${maxCol}, ${currentCol} + 1)`,
          }
        : {
            [meaning ? "meaningIncorrect" : "readingIncorrect"]: sql`${incorrectCol} + 1`,
            [meaning ? "meaningCurrentStreak" : "readingCurrentStreak"]: 0,
          },
    )
    .where(
      and(eq(mojiMoriProgressTable.userId, userId), eq(mojiMoriProgressTable.subjectId, subjectId)),
    );
}

export async function gradeStudyItem(
  userId: number,
  kind: StudyKind,
  subjectId: number,
  meaning: string | undefined,
  reading: string | undefined,
  word?: string,
  expectedStage?: number,
): Promise<GradeResult & { srsStage: number; level: number; leveledUp: boolean }> {
  const [subject] = await db
    .select()
    .from(mojiMoriSubjectsTable)
    .where(eq(mojiMoriSubjectsTable.id, subjectId))
    .limit(1);
  if (!subject) throw new Error("Not found");
  const row = (await progressBySubjectId(userId, [subjectId])).get(subjectId);
  const fromStage = row?.srsStage ?? 0;
  const levelBefore = await ensureMojiMoriUser(userId);
  const unchanged = {
    meaningCorrect: null,
    readingCorrect: null,
    wordCorrect: null,
    shake: false,
    wantedType: null,
    passed: false,
    srsStage: fromStage,
    level: levelBefore,
    leveledUp: false,
  };
  if (kind === "lesson" && fromStage >= 1) return unchanged;
  if (kind === "review" && expectedStage != null && fromStage !== expectedStage) return unchanged;
  if (kind === "review") {
    const [openPrompt] = await db
      .select({ prompt: mojiMoriOpenPromptsTable.prompt })
      .from(mojiMoriOpenPromptsTable)
      .where(
        and(
          eq(mojiMoriOpenPromptsTable.userId, userId),
          eq(mojiMoriOpenPromptsTable.subjectId, subjectId),
        ),
      )
      .limit(1);
    if (openPrompt) return unchanged;
  }
  const lookup = await componentLookup(subject.componentSubjectIds);
  const graded = gradeAnswers(
    subject.objectType,
    subject.meanings,
    subject.readings,
    meaning,
    reading,
    subject.auxiliaryMeanings,
    componentRadicalMeanings(subject.componentSubjectIds, lookup),
  );

  if (graded.shake) {
    return { ...graded, srsStage: fromStage, level: levelBefore, leveledUp: false };
  }

  let wordCorrect: boolean | null = null;
  const asked = {
    meaning: meaning !== undefined,
    reading: reading !== undefined,
    word: word !== undefined,
  };
  if (kind !== "lesson" && subject.objectType === "vocabulary" && (kind !== "extra" || asked.word)) {
    const lookup = await componentLookup(subject.componentSubjectIds);
    const kanji = compositionKanji(subject.componentSubjectIds, (id) => lookup.get(id)).join("");
    if (kanji) {
      wordCorrect = wordAnswerCorrect(word, subject.meanings, subject.auxiliaryMeanings, kanji);
    }
  }
  if (kind === "extra" && asked.word && subject.objectType === "kanji" && subject.characters) {
    wordCorrect = wordAnswerCorrect(word, subject.meanings, subject.auxiliaryMeanings, subject.characters);
  }
  const scored = applyWordGrade(graded, wordCorrect);

  if (kind === "extra") {
    await writeAttempts(
      userId,
      subjectId,
      "extra",
      subject.objectType,
      scored,
      fromStage,
      fromStage,
      db,
      asked,
    );
    return { ...scored, srsStage: fromStage, level: levelBefore, leveledUp: false };
  }

  if (kind === "lesson") {
    const allowed = await lessonCandidates(userId, levelBefore);
    if (!allowed.some((item) => item.id === subjectId)) throw new Error("Item is not in lessons");
    if (!scored.passed) {
      await writeAttempts(userId, subjectId, "lesson", subject.objectType, scored, 0, 0);
      return { ...scored, srsStage: 0, level: levelBefore, leveledUp: false };
    }
    const settings = await studySettings(userId);
    const done = await lessonsDoneToday(userId);
    if (settings.dailyLessonCap !== 0 && done >= settings.dailyLessonCap) {
      throw new Error("Daily lesson limit reached");
    }
    await applyStage(userId, subjectId, 1, 0, levelBefore, row?.unlockedAt ?? new Date());
    await writeAttempts(userId, subjectId, "lesson", subject.objectType, scored, 0, 1);
    const moved = await maybeLevelUp(userId);
    return { ...scored, srsStage: 1, level: moved.level, leveledUp: moved.leveledUp };
  }

  if (fromStage < 1 || fromStage >= COMPLETED_STAGE) throw new Error("Item is not in reviews");
  if (!scored.passed) {
    const dropped = nextStageOnWrong(fromStage, row?.incorrectCount ?? 0);
    if (row) await rememberWrongUndo(db, userId, subjectId, row);
    await applyStage(userId, subjectId, dropped.stage, dropped.incorrectCount, levelBefore, row?.unlockedAt ?? new Date());
    await writeAttempts(userId, subjectId, "review", subject.objectType, scored, fromStage, dropped.stage);
    return { ...scored, srsStage: dropped.stage, level: levelBefore, leveledUp: false };
  }
  const next = nextStageOnCorrect(fromStage);
  await clearWrongUndo(db, userId, subjectId);
  await applyStage(userId, subjectId, next, 0, levelBefore, row?.unlockedAt ?? new Date());
  await writeAttempts(userId, subjectId, "review", subject.objectType, scored, fromStage, next);
  const moved = await maybeLevelUp(userId);
  return { ...scored, srsStage: next, level: moved.level, leveledUp: moved.leveledUp };
}

export async function gradeStudyBatch(
  userId: number,
  kind: StudyKind,
  items: Array<{
    subjectId: number;
    meaning?: string;
    reading?: string;
    word?: string;
    expectedStage?: number;
  }>,
) {
  const results: Array<GradeResult & { srsStage: number; level: number; leveledUp: boolean }> = [];
  let error: string | undefined;
  for (const item of items) {
    try {
      results.push(
        await gradeStudyItem(
          userId,
          kind,
          item.subjectId,
          item.meaning,
          item.reading,
          item.word,
          item.expectedStage,
        ),
      );
    } catch (err) {
      error = err instanceof Error ? err.message : "Could not save";
      break;
    }
  }
  return { results, error };
}

export async function acceptReviewPrompt(
  userId: number,
  input: {
    subjectId: number;
    prompt: ReviewPrompt;
    answer: string;
    correct: boolean;
    idempotencyKey: string;
    expectedStage: number;
  },
) {
  const [subject] = await db
    .select()
    .from(mojiMoriSubjectsTable)
    .where(eq(mojiMoriSubjectsTable.id, input.subjectId))
    .limit(1);
  if (!subject) throw new Error("Not found");
  const lookup = await componentLookup(subject.componentSubjectIds);
  const wordKanji = compositionKanji(subject.componentSubjectIds, (id) => lookup.get(id));
  const required = requiredReviewPrompts(subject.objectType, wordKanji.length > 0);
  if (!required.includes(input.prompt)) throw new Error("Prompt does not apply");
  const componentMeanings = componentRadicalMeanings(subject.componentSubjectIds, lookup);
  const levelBefore = await ensureMojiMoriUser(userId);
  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        srsStage: mojiMoriProgressTable.srsStage,
        availableAt: mojiMoriProgressTable.availableAt,
        incorrectCount: mojiMoriProgressTable.incorrectCount,
        passedAt: mojiMoriProgressTable.passedAt,
        burnedAt: mojiMoriProgressTable.burnedAt,
        unlockedAt: mojiMoriProgressTable.unlockedAt,
        meaningCorrect: mojiMoriProgressTable.meaningCorrect,
        meaningIncorrect: mojiMoriProgressTable.meaningIncorrect,
        meaningCurrentStreak: mojiMoriProgressTable.meaningCurrentStreak,
        meaningMaxStreak: mojiMoriProgressTable.meaningMaxStreak,
        readingCorrect: mojiMoriProgressTable.readingCorrect,
        readingIncorrect: mojiMoriProgressTable.readingIncorrect,
        readingCurrentStreak: mojiMoriProgressTable.readingCurrentStreak,
        readingMaxStreak: mojiMoriProgressTable.readingMaxStreak,
      })
      .from(mojiMoriProgressTable)
      .where(
        and(
          eq(mojiMoriProgressTable.userId, userId),
          eq(mojiMoriProgressTable.subjectId, input.subjectId),
        ),
      )
      .for("update");
    if (!row || row.srsStage < 1 || row.srsStage >= COMPLETED_STAGE) {
      throw new Error("Item is not in reviews");
    }
    const inserted = await tx
      .insert(mojiMoriPromptReceiptsTable)
      .values({
        userId,
        idempotencyKey: input.idempotencyKey,
        subjectId: input.subjectId,
        prompt: input.prompt,
        answer: input.answer,
        correct: input.correct,
      })
      .onConflictDoNothing()
      .returning({ key: mojiMoriPromptReceiptsTable.idempotencyKey });
    if (
      acceptOutcome({ receiptInserted: inserted.length > 0, decision: "wait" }) === "duplicate"
    ) {
      return { duplicate: true, graded: false, stale: false, srsStage: row.srsStage, leveledUp: false };
    }
    if (row.srsStage !== input.expectedStage) {
      return { duplicate: false, graded: false, stale: true, srsStage: row.srsStage, leveledUp: false };
    }
    await tx
      .insert(mojiMoriOpenPromptsTable)
      .values({
        userId,
        subjectId: input.subjectId,
        prompt: input.prompt,
        answer: input.answer,
        correct: input.correct,
        idempotencyKey: input.idempotencyKey,
      })
      .onConflictDoNothing();
    const open = await tx
      .select()
      .from(mojiMoriOpenPromptsTable)
      .where(
        and(
          eq(mojiMoriOpenPromptsTable.userId, userId),
          eq(mojiMoriOpenPromptsTable.subjectId, input.subjectId),
        ),
      );
    const decision = completionDecision({
      storedPrompts: open.map((item) => item.prompt),
      required,
      stage: row.srsStage,
      expectedStage: input.expectedStage,
    });
    if (decision !== "grade") {
      return { duplicate: false, graded: false, stale: false, srsStage: row.srsStage, leveledUp: false };
    }
    const stored = (prompt: ReviewPrompt) => open.find((item) => item.prompt === prompt)?.answer;
    const graded = gradeAnswers(
      subject.objectType,
      subject.meanings,
      subject.readings,
      stored("meaning"),
      stored("reading"),
      subject.auxiliaryMeanings,
      componentMeanings,
    );
    let wordCorrect: boolean | null = null;
    if (required.includes("word")) {
      wordCorrect = wordAnswerCorrect(
        stored("word"),
        subject.meanings,
        subject.auxiliaryMeanings,
        wordKanji.join(""),
      );
    }
    const scored = applyWordGrade(graded, wordCorrect);
    const next = scored.passed
      ? { stage: nextStageOnCorrect(row.srsStage), incorrectCount: 0 }
      : nextStageOnWrong(row.srsStage, row.incorrectCount);
    const executor = tx as unknown as StudyDb;
    if (scored.passed) await clearWrongUndo(executor, userId, input.subjectId);
    else await rememberWrongUndo(executor, userId, input.subjectId, row);
    await applyStage(
      userId,
      input.subjectId,
      next.stage,
      next.incorrectCount,
      levelBefore,
      row.unlockedAt ?? new Date(),
      executor,
      false,
    );
    await writeAttempts(
      userId,
      input.subjectId,
      "review",
      subject.objectType,
      scored,
      row.srsStage,
      next.stage,
      executor,
    );
    await tx
      .delete(mojiMoriOpenPromptsTable)
      .where(
        and(
          eq(mojiMoriOpenPromptsTable.userId, userId),
          eq(mojiMoriOpenPromptsTable.subjectId, input.subjectId),
        ),
      );
    return { duplicate: false, graded: true, stale: false, srsStage: next.stage, leveledUp: false };
  });
  if (!outcome.graded) return outcome;
  await refreshDependents(userId, input.subjectId);
  const moved = await maybeLevelUp(userId);
  return { ...outcome, leveledUp: moved.leveledUp };
}

function cleanCheckpointTasks(tasks: MojiMoriCheckpointTask[]) {
  const seen = new Set<string>();
  const clean: MojiMoriCheckpointTask[] = [];
  for (const task of tasks) {
    if (!Number.isInteger(task.subjectId) || task.subjectId <= 0) continue;
    if (!isReviewPrompt(task.prompt)) continue;
    if (!Number.isInteger(task.expectedStage) || task.expectedStage < 1) continue;
    const key = taskKey(task.subjectId, task.prompt);
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push({
      subjectId: task.subjectId,
      prompt: task.prompt,
      expectedStage: task.expectedStage,
    });
  }
  return clean.slice(0, 8000);
}

async function openPromptRows(userId: number) {
  return db
    .select({
      subjectId: mojiMoriOpenPromptsTable.subjectId,
      prompt: mojiMoriOpenPromptsTable.prompt,
      answer: mojiMoriOpenPromptsTable.answer,
      correct: mojiMoriOpenPromptsTable.correct,
    })
    .from(mojiMoriOpenPromptsTable)
    .where(eq(mojiMoriOpenPromptsTable.userId, userId));
}

export async function readReviewResume(userId: number) {
  const openPrompts = await openPromptRows(userId);
  const [checkpoint] = await db
    .select()
    .from(mojiMoriReviewCheckpointsTable)
    .where(eq(mojiMoriReviewCheckpointsTable.userId, userId))
    .limit(1);
  if (!checkpoint) return { checkpoint: null, openPrompts };
  const tasks = cleanCheckpointTasks(checkpoint.tasks ?? []);
  const subjectIds = [...new Set(tasks.map((task) => task.subjectId))];
  const progress = await progressBySubjectId(userId, subjectIds);
  const now = new Date();
  const openKeys = new Set(openPrompts.map((item) => taskKey(item.subjectId, item.prompt)));
  const openSubjects = new Set(openPrompts.map((item) => item.subjectId));
  const kept = reconcileCheckpointTasks(tasks, {
    openKeys,
    stageOf: (subjectId) => progress.get(subjectId)?.srsStage ?? null,
    due: (subjectId) => {
      const row = progress.get(subjectId);
      if (!row || row.srsStage < 1 || row.srsStage >= COMPLETED_STAGE) return false;
      return row.availableAt == null || row.availableAt <= now;
    },
    hasOpenSubject: (subjectId) => openSubjects.has(subjectId),
  });
  if (kept.length !== tasks.length) {
    if (kept.length === 0) await deleteReviewCheckpoint(userId);
    else {
      await db
        .update(mojiMoriReviewCheckpointsTable)
        .set({ tasks: kept, updatedAt: new Date() })
        .where(eq(mojiMoriReviewCheckpointsTable.userId, userId));
    }
  }
  return { checkpoint: kept.length > 0 ? { tasks: kept } : null, openPrompts };
}

export async function saveReviewCheckpoint(userId: number, tasks: MojiMoriCheckpointTask[]) {
  const clean = cleanCheckpointTasks(tasks);
  if (clean.length === 0) {
    await deleteReviewCheckpoint(userId);
    return { tasks: [] as MojiMoriCheckpointTask[] };
  }
  await db
    .insert(mojiMoriReviewCheckpointsTable)
    .values({ userId, tasks: clean, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: mojiMoriReviewCheckpointsTable.userId,
      set: { tasks: clean, updatedAt: new Date() },
    });
  return { tasks: clean };
}

export async function deleteReviewCheckpoint(userId: number) {
  await db
    .delete(mojiMoriReviewCheckpointsTable)
    .where(eq(mojiMoriReviewCheckpointsTable.userId, userId));
  return { tasks: [] as MojiMoriCheckpointTask[] };
}

export async function dropCheckpointTask(userId: number, subjectId: number, prompt: ReviewPrompt) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(mojiMoriReviewCheckpointsTable)
      .where(eq(mojiMoriReviewCheckpointsTable.userId, userId))
      .for("update");
    if (!row) return [] as MojiMoriCheckpointTask[];
    const tasks = cleanCheckpointTasks(row.tasks ?? []).filter(
      (task) => !(task.subjectId === subjectId && task.prompt === prompt),
    );
    if (tasks.length === 0) {
      await tx
        .delete(mojiMoriReviewCheckpointsTable)
        .where(eq(mojiMoriReviewCheckpointsTable.userId, userId));
      return [] as MojiMoriCheckpointTask[];
    }
    await tx
      .update(mojiMoriReviewCheckpointsTable)
      .set({ tasks, updatedAt: new Date() })
      .where(eq(mojiMoriReviewCheckpointsTable.userId, userId));
    return tasks;
  });
}

type UndoSnapshot = {
  srsStage: number;
  availableAt: Date | null;
  incorrectCount: number;
  passedAt: Date | null;
  burnedAt: Date | null;
  meaningCorrect: number;
  meaningIncorrect: number;
  meaningCurrentStreak: number;
  meaningMaxStreak: number;
  readingCorrect: number;
  readingIncorrect: number;
  readingCurrentStreak: number;
  readingMaxStreak: number;
};

function undoColumns(row: UndoSnapshot, gradedAt: Date) {
  return {
    srsStage: row.srsStage,
    availableAt: row.availableAt,
    incorrectCount: row.incorrectCount,
    passedAt: row.passedAt,
    burnedAt: row.burnedAt,
    meaningCorrect: row.meaningCorrect,
    meaningIncorrect: row.meaningIncorrect,
    meaningCurrentStreak: row.meaningCurrentStreak,
    meaningMaxStreak: row.meaningMaxStreak,
    readingCorrect: row.readingCorrect,
    readingIncorrect: row.readingIncorrect,
    readingCurrentStreak: row.readingCurrentStreak,
    readingMaxStreak: row.readingMaxStreak,
    gradedAt,
  };
}

async function rememberWrongUndo(
  executor: StudyDb,
  userId: number,
  subjectId: number,
  row: UndoSnapshot,
) {
  const values = undoColumns(row, new Date());
  await executor
    .insert(mojiMoriReviewUndoTable)
    .values({ userId, subjectId, ...values })
    .onConflictDoUpdate({
      target: [mojiMoriReviewUndoTable.userId, mojiMoriReviewUndoTable.subjectId],
      set: values,
    });
}

async function clearWrongUndo(executor: StudyDb, userId: number, subjectId: number) {
  await executor
    .delete(mojiMoriReviewUndoTable)
    .where(
      and(eq(mojiMoriReviewUndoTable.userId, userId), eq(mojiMoriReviewUndoTable.subjectId, subjectId)),
    );
}

/** Put the card back where it was before the wrong review. A later correct answer is a new review. */
export async function undoReviewMistake(userId: number, subjectId: number) {
  const [subject] = await db
    .select()
    .from(mojiMoriSubjectsTable)
    .where(eq(mojiMoriSubjectsTable.id, subjectId))
    .limit(1);
  if (!subject) throw new Error("Not found");
  const lookup = await componentLookup(subject.componentSubjectIds);
  const prompts = requiredReviewPrompts(
    subject.objectType,
    compositionKanji(subject.componentSubjectIds, (id) => lookup.get(id)).length > 0,
  );
  const restored = await db.transaction(async (tx) => {
    const [snap] = await tx
      .select()
      .from(mojiMoriReviewUndoTable)
      .where(
        and(eq(mojiMoriReviewUndoTable.userId, userId), eq(mojiMoriReviewUndoTable.subjectId, subjectId)),
      )
      .for("update");
    if (!snap) throw new Error("Nothing to undo");
    await tx
      .update(mojiMoriProgressTable)
      .set({
        srsStage: snap.srsStage,
        availableAt: snap.availableAt,
        incorrectCount: snap.incorrectCount,
        passedAt: snap.passedAt,
        burnedAt: snap.burnedAt,
        meaningCorrect: snap.meaningCorrect,
        meaningIncorrect: snap.meaningIncorrect,
        meaningCurrentStreak: snap.meaningCurrentStreak,
        meaningMaxStreak: snap.meaningMaxStreak,
        readingCorrect: snap.readingCorrect,
        readingIncorrect: snap.readingIncorrect,
        readingCurrentStreak: snap.readingCurrentStreak,
        readingMaxStreak: snap.readingMaxStreak,
      })
      .where(
        and(eq(mojiMoriProgressTable.userId, userId), eq(mojiMoriProgressTable.subjectId, subjectId)),
      );
    await tx
      .delete(mojiMoriReviewsTable)
      .where(
        and(
          eq(mojiMoriReviewsTable.userId, userId),
          eq(mojiMoriReviewsTable.subjectId, subjectId),
          eq(mojiMoriReviewsTable.kind, "review"),
          gte(mojiMoriReviewsTable.createdAt, new Date(snap.gradedAt.getTime() - 5000)),
        ),
      );
    await tx
      .delete(mojiMoriOpenPromptsTable)
      .where(
        and(
          eq(mojiMoriOpenPromptsTable.userId, userId),
          eq(mojiMoriOpenPromptsTable.subjectId, subjectId),
        ),
      );
    await tx
      .delete(mojiMoriReviewUndoTable)
      .where(
        and(eq(mojiMoriReviewUndoTable.userId, userId), eq(mojiMoriReviewUndoTable.subjectId, subjectId)),
      );
    const [checkpoint] = await tx
      .select()
      .from(mojiMoriReviewCheckpointsTable)
      .where(eq(mojiMoriReviewCheckpointsTable.userId, userId))
      .for("update");
    if (checkpoint) {
      const present = new Set(
        checkpoint.tasks.filter((task) => task.subjectId === subjectId).map((task) => task.prompt),
      );
      const added: MojiMoriCheckpointTask[] = prompts
        .filter((prompt) => !present.has(prompt))
        .map((prompt) => ({ subjectId, prompt, expectedStage: snap.srsStage }));
      if (added.length > 0) {
        await tx
          .update(mojiMoriReviewCheckpointsTable)
          .set({ tasks: [...checkpoint.tasks, ...added], updatedAt: new Date() })
          .where(eq(mojiMoriReviewCheckpointsTable.userId, userId));
      }
    }
    return { srsStage: snap.srsStage, availableAt: snap.availableAt };
  });
  await refreshDependents(userId, subjectId);
  return restored;
}

async function applyStage(
  userId: number,
  subjectId: number,
  srsStage: number,
  incorrectCount: number,
  userLevel: number,
  unlockedAt: Date,
  executor: StudyDb = db,
  refresh = true,
) {
  const now = new Date();
  const passed = srsStage >= UNLOCK_THRESHOLD;
  const burned = srsStage >= COMPLETED_STAGE;
  const availableAt = availableAfter(now, srsStage, userLevel);
  await executor
    .insert(mojiMoriProgressTable)
    .values({
      userId,
      subjectId,
      srsStage,
      unlockedAt,
      startedAt: now,
      passedAt: passed ? now : null,
      burnedAt: burned ? now : null,
      availableAt,
      incorrectCount,
    })
    .onConflictDoUpdate({
      target: [mojiMoriProgressTable.userId, mojiMoriProgressTable.subjectId],
      set: {
        srsStage,
        unlockedAt: sql`coalesce(${mojiMoriProgressTable.unlockedAt}, ${unlockedAt})`,
        startedAt: sql`coalesce(${mojiMoriProgressTable.startedAt}, ${now})`,
        passedAt: passed ? sql`coalesce(${mojiMoriProgressTable.passedAt}, ${now})` : null,
        burnedAt: burned ? sql`coalesce(${mojiMoriProgressTable.burnedAt}, ${now})` : null,
        availableAt,
        incorrectCount,
      },
    });
  if (refresh) await refreshDependents(userId, subjectId);
}

export async function saveSubjectNotes(
  userId: number,
  subjectId: number,
  meaningNote: string,
  readingNote: string,
) {
  await db
    .insert(mojiMoriProgressTable)
    .values({
      userId,
      subjectId,
      srsStage: 0,
      meaningNote,
      readingNote,
    })
    .onConflictDoUpdate({
      target: [mojiMoriProgressTable.userId, mojiMoriProgressTable.subjectId],
      set: { meaningNote, readingNote },
    });
}

export async function unburnSubject(userId: number, subjectId: number) {
  const row = (await progressBySubjectId(userId, [subjectId])).get(subjectId);
  if (!row || row.srsStage < COMPLETED_STAGE) throw new Error("Item is not legendary");
  const level = await ensureMojiMoriUser(userId);
  await applyStage(userId, subjectId, 1, 0, level, row.unlockedAt ?? new Date());
  return { srsStage: 1 };
}

type ActivityBucket = { at: Date; kind: string; total: number; correct: number };

async function activityBuckets(userId: number): Promise<ActivityBucket[]> {
  const rows = await db
    .select({
      at: sql<string>`date_trunc('hour', ${mojiMoriReviewsTable.createdAt})`,
      kind: mojiMoriReviewsTable.kind,
      total: sql<number>`count(*)::int`,
      correct: sql<number>`count(*) filter (where ${mojiMoriReviewsTable.correct})::int`,
    })
    .from(mojiMoriReviewsTable)
    .where(
      and(
        eq(mojiMoriReviewsTable.userId, userId),
        or(eq(mojiMoriReviewsTable.kind, "lesson"), eq(mojiMoriReviewsTable.kind, "review")),
      ),
    )
    .groupBy(
      sql`date_trunc('hour', ${mojiMoriReviewsTable.createdAt})`,
      mojiMoriReviewsTable.kind,
    );
  return rows.map((row) => ({
    at: new Date(row.at),
    kind: row.kind,
    total: Number(row.total),
    correct: Number(row.correct),
  }));
}

function countTypes(items: { objectType: string }[]) {
  const counts = { radical: 0, kanji: 0, vocabulary: 0 };
  for (const item of items) {
    if (item.objectType === "radical" || item.objectType === "kanji" || item.objectType === "vocabulary") {
      counts[item.objectType] += 1;
    }
  }
  return counts;
}

export async function studySnapshot(userId: number) {
  const settings = await studySettings(userId);
  const lessons = await lessonCandidates(userId, settings.level);
  const done = await lessonsDoneToday(userId);
  const dueRows = await reviewDueRows(userId);
  const reviews = {
    due: dueRows.length,
    apprenticeDue: dueRows.filter((row) => row.srsStage <= 4).length,
    items: dueRows,
  };
  const lessonLimit =
    settings.dailyLessonCap === 0
      ? lessons.length
      : Math.min(lessons.length, Math.max(0, settings.dailyLessonCap - done));
  const lessonSlice = (settings.interleaveLessons ? interleave(lessons) : lessons).slice(0, lessonLimit);
  const now = new Date();
  const upcoming = await db
    .select({ availableAt: mojiMoriProgressTable.availableAt })
    .from(mojiMoriProgressTable)
    .where(
      and(
        eq(mojiMoriProgressTable.userId, userId),
        gte(mojiMoriProgressTable.srsStage, 1),
        lte(mojiMoriProgressTable.srsStage, COMPLETED_STAGE - 1),
        gte(mojiMoriProgressTable.availableAt, now),
        lte(mojiMoriProgressTable.availableAt, addDays(now, 5)),
      ),
    );
  const [recentLessons] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(mojiMoriProgressTable)
    .where(
      and(
        eq(mojiMoriProgressTable.userId, userId),
        gte(mojiMoriProgressTable.srsStage, 1),
        lte(mojiMoriProgressTable.srsStage, 4),
      ),
    );
  const [cooked] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(mojiMoriProgressTable)
    .where(and(eq(mojiMoriProgressTable.userId, userId), gte(mojiMoriProgressTable.srsStage, COMPLETED_STAGE)));
  const [bookmarks] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(mojiMoriBookmarksTable)
    .where(eq(mojiMoriBookmarksTable.userId, userId));
  const [leeches] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(mojiMoriProgressTable)
    .where(leechFilter(userId));
  const activity = await activityBuckets(userId);
  const mistakes = await recentMistakes(userId);
  return {
    settings: {
      lessonBatchSize: settings.lessonBatchSize,
      dailyLessonCap: settings.dailyLessonCap,
      interleaveLessons: settings.interleaveLessons,
      reviewOrder: settings.reviewOrder,
    },
    lessons: {
      available: lessons.length,
      dailyRemaining:
        settings.dailyLessonCap === 0 ? null : Math.max(0, settings.dailyLessonCap - done),
      batchSize: settings.lessonBatchSize,
      byType: countTypes(lessonSlice),
    },
    reviews: {
      due: reviews.due,
      apprenticeDue: reviews.apprenticeDue,
      byType: countTypes(reviews.items),
    },
    forecast: buildForecast(
      upcoming.map((row) => row.availableAt).filter((at): at is Date => at != null),
      now,
    ),
    mistakes,
    extra: {
      recentLessons: Number(recentLessons?.count ?? 0),
      recentMistakes: mistakes.length,
      cooked: Number(cooked?.count ?? 0),
      bookmarks: Number(bookmarks?.count ?? 0),
      leeches: Number(leeches?.count ?? 0),
    },
    completed: periodStats(activity, now, false),
    accuracy: periodStats(activity, now, true),
    reviewDays: reviewDays(activity, now),
    heatmap: heatmapFrom(activity, now),
    week: await weeklyReport(userId, settings.level, now),
    lists: await itemLists(userId),
    streak: streakFrom(activity, now),
  };
}

function buildForecast(times: Date[], now: Date) {
  const start = startOfDay(now);
  const days = Array.from({ length: 5 }, (_, index) => {
    const day = addDays(start, index);
    const hours = Array.from({ length: 24 }, (_, hour) => {
      const at = new Date(day);
      at.setHours(hour, 0, 0, 0);
      return { at: at.toISOString(), count: 0 };
    });
    return { date: dateKey(day), count: 0, hours };
  });
  for (const time of times) {
    const day = days.find((item) => item.date === dateKey(time));
    if (!day) continue;
    const slot = day.hours.find((hour) => {
      const startAt = new Date(hour.at);
      const end = new Date(startAt);
      end.setHours(end.getHours() + 1);
      return time >= startAt && time < end;
    });
    if (slot) slot.count += 1;
    day.count += 1;
  }
  const next24End = new Date(now.getTime() + 24 * 60 * 60 * 1000);
  const next24 = times.filter((time) => time >= now && time < next24End).length;
  return { next24, days };
}

async function recentMistakes(userId: number) {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const rows = await db
    .select({
      subjectId: mojiMoriReviewsTable.subjectId,
      correct: mojiMoriReviewsTable.correct,
      characters: mojiMoriSubjectsTable.characters,
      objectType: mojiMoriSubjectsTable.objectType,
      level: mojiMoriSubjectsTable.level,
      slug: mojiMoriSubjectsTable.slug,
      meanings: mojiMoriSubjectsTable.meanings,
      readings: mojiMoriSubjectsTable.readings,
      characterImages: mojiMoriSubjectsTable.characterImages,
      lessonPosition: mojiMoriSubjectsTable.lessonPosition,
      srsStage: mojiMoriProgressTable.srsStage,
    })
    .from(mojiMoriReviewsTable)
    .innerJoin(
      mojiMoriSubjectsTable,
      eq(mojiMoriReviewsTable.subjectId, mojiMoriSubjectsTable.id),
    )
    .leftJoin(
      mojiMoriProgressTable,
      and(
        eq(mojiMoriProgressTable.subjectId, mojiMoriSubjectsTable.id),
        eq(mojiMoriProgressTable.userId, userId),
      ),
    )
    .where(
      and(
        eq(mojiMoriReviewsTable.userId, userId),
        eq(mojiMoriReviewsTable.kind, "review"),
        gte(mojiMoriReviewsTable.createdAt, since),
      ),
    )
    .orderBy(asc(mojiMoriReviewsTable.createdAt));
  const bySubject = new Map<
    number,
    {
      subjectId: number;
      characters: string | null;
      objectType: string;
      count: number;
      level: number;
      slug: string;
      primaryMeaning: string;
      primaryReading: string;
      characterImages: SubjectRow["characterImages"];
      lessonPosition: number;
      srsStage: number;
    }
  >();
  for (const row of rows) {
    const current = bySubject.get(row.subjectId) ?? {
      subjectId: row.subjectId,
      characters: row.characters,
      objectType: row.objectType,
      count: 0,
      level: row.level,
      slug: row.slug,
      primaryMeaning: primaryMeaning(row.meanings),
      primaryReading: primaryReading(row.readings),
      characterImages: row.characterImages,
      lessonPosition: row.lessonPosition,
      srsStage: row.srsStage ?? 0,
    };
    current.count = row.correct ? 0 : current.count + 1;
    bySubject.set(row.subjectId, current);
  }
  return [...bySubject.values()].filter((item) => item.count > 0).sort((a, b) => b.count - a.count);
}

function bucketOverlaps(at: Date, start: Date | null, end: Date | null): boolean {
  const hourEnd = at.getTime() + 60 * 60 * 1000;
  if (start && hourEnd <= start.getTime()) return false;
  if (end && at.getTime() >= end.getTime()) return false;
  return true;
}

function periodStats(logs: ActivityBucket[], now: Date, accuracy: boolean) {
  const today = startOfDay(now);
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const yearStart = new Date(now.getFullYear(), 0, 1);
  const windows = [
    { key: "today", start: today, end: now, prevStart: addDays(today, -1), prevEnd: addDays(now, -1) },
    { key: "7d", start: addDays(now, -7), end: now, prevStart: addDays(now, -14), prevEnd: addDays(now, -7) },
    {
      key: "month",
      start: monthStart,
      end: now,
      prevStart: new Date(now.getFullYear(), now.getMonth() - 1, 1),
      prevEnd: new Date(now.getFullYear(), now.getMonth() - 1, now.getDate(), now.getHours(), now.getMinutes()),
    },
    { key: "28d", start: addDays(now, -28), end: now, prevStart: addDays(now, -56), prevEnd: addDays(now, -28) },
    {
      key: "year",
      start: yearStart,
      end: now,
      prevStart: new Date(now.getFullYear() - 1, 0, 1),
      prevEnd: new Date(now.getFullYear() - 1, now.getMonth(), now.getDate()),
    },
    { key: "365d", start: addDays(now, -365), end: now, prevStart: addDays(now, -730), prevEnd: addDays(now, -365) },
    { key: "all", start: null as Date | null, end: null as Date | null, prevStart: null, prevEnd: null },
  ];
  return windows.map((window) => ({
    key: window.key,
    current: measure(logs, window.start, window.end, accuracy),
    previous:
      window.key === "all" ? null : measure(logs, window.prevStart, window.prevEnd, accuracy),
  }));
}

function measure(logs: ActivityBucket[], start: Date | null, end: Date | null, accuracy: boolean) {
  let total = 0;
  let correct = 0;
  for (const row of logs) {
    if (row.kind !== "review" || !bucketOverlaps(row.at, start, end)) continue;
    total += row.total;
    correct += row.correct;
  }
  if (!accuracy) return total;
  if (total === 0) return null;
  return Math.round((correct / total) * 1000) / 10;
}

function reviewDays(logs: ActivityBucket[], now: Date) {
  const today = startOfDay(now);
  const yearStart = new Date(now.getFullYear(), 0, 1);
  const monthAgo = addDays(today, -29);
  const start = monthAgo < yearStart ? monthAgo : yearStart;
  const totals = new Map<string, { count: number; correct: number }>();
  for (const row of logs) {
    if (row.kind !== "review" || row.at < start || row.at > now) continue;
    const key = dateKey(row.at);
    const bucket = totals.get(key) ?? { count: 0, correct: 0 };
    bucket.count += row.total;
    bucket.correct += row.correct;
    totals.set(key, bucket);
  }
  const days: { date: string; count: number; correct: number }[] = [];
  for (let cursor = new Date(start); cursor <= today; cursor = addDays(cursor, 1)) {
    const key = dateKey(cursor);
    const bucket = totals.get(key) ?? { count: 0, correct: 0 };
    days.push({ date: key, count: bucket.count, correct: bucket.correct });
  }
  return days;
}

function startOfWeek(date: Date) {
  const start = startOfDay(date);
  const sinceMonday = (start.getDay() + 6) % 7;
  return addDays(start, -sinceMonday);
}

function heatmapFrom(logs: ActivityBucket[], now: Date) {
  const counts = new Map<string, number>();
  for (const row of logs) {
    if (row.kind !== "lesson" && row.kind !== "review") continue;
    const key = dateKey(row.at);
    counts.set(key, (counts.get(key) ?? 0) + row.total);
  }
  const start = startOfWeek(addDays(startOfDay(now), -364));
  const end = startOfDay(now);
  const days: { date: string; count: number }[] = [];
  for (let cursor = start; cursor <= end; cursor = addDays(cursor, 1)) {
    const date = dateKey(cursor);
    days.push({ date, count: counts.get(date) ?? 0 });
  }
  return days;
}

async function weeklyReport(userId: number, level: number, now: Date) {
  const start = startOfWeek(now);
  const started = await db
    .select({ level: mojiMoriSubjectsTable.level })
    .from(mojiMoriProgressTable)
    .innerJoin(
      mojiMoriSubjectsTable,
      eq(mojiMoriProgressTable.subjectId, mojiMoriSubjectsTable.id),
    )
    .where(
      and(
        eq(mojiMoriProgressTable.userId, userId),
        gte(mojiMoriProgressTable.srsStage, 1),
        gte(mojiMoriProgressTable.startedAt, start),
      ),
    );
  const [reviews] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(mojiMoriReviewsTable)
    .where(
      and(
        eq(mojiMoriReviewsTable.userId, userId),
        eq(mojiMoriReviewsTable.kind, "review"),
        eq(mojiMoriReviewsTable.prompt, "meaning"),
        gte(mojiMoriReviewsTable.createdAt, start),
      ),
    );
  const levels = [...new Set(started.map((row) => row.level))].sort((a, b) => a - b);
  return {
    newCards: started.length,
    reviews: Number(reviews?.count ?? 0),
    level,
    levels,
  };
}

function streakFrom(logs: ActivityBucket[], now: Date) {
  const days = new Set<string>();
  for (const row of logs) {
    if ((row.kind === "lesson" || row.kind === "review") && row.total > 0) {
      days.add(dateKey(row.at));
    }
  }
  const today = startOfDay(now);
  let cursor = days.has(dateKey(today)) ? today : addDays(today, -1);
  let current = 0;
  while (days.has(dateKey(cursor))) {
    current += 1;
    cursor = addDays(cursor, -1);
  }
  const sorted = [...days].sort();
  let best = 0;
  let run = 0;
  let previous: string | null = null;
  for (const day of sorted) {
    const follows =
      previous != null && dateKey(addDays(new Date(`${previous}T00:00:00`), 1)) === day;
    run = follows ? run + 1 : 1;
    best = Math.max(best, run);
    previous = day;
  }
  return { current, best, daysStudied: days.size };
}

async function itemLists(userId: number) {
  const since = addDays(new Date(), -30);
  const cooked = await db
    .select({
      id: mojiMoriSubjectsTable.id,
      characters: mojiMoriSubjectsTable.characters,
      objectType: mojiMoriSubjectsTable.objectType,
    })
    .from(mojiMoriProgressTable)
    .innerJoin(mojiMoriSubjectsTable, eq(mojiMoriProgressTable.subjectId, mojiMoriSubjectsTable.id))
    .where(
      and(
        eq(mojiMoriProgressTable.userId, userId),
        gte(mojiMoriProgressTable.srsStage, COMPLETED_STAGE),
        gte(mojiMoriProgressTable.burnedAt, since),
      ),
    )
    .orderBy(desc(mojiMoriProgressTable.burnedAt))
    .limit(10);
  const unlocked = await db
    .select({
      id: mojiMoriSubjectsTable.id,
      characters: mojiMoriSubjectsTable.characters,
      objectType: mojiMoriSubjectsTable.objectType,
    })
    .from(mojiMoriProgressTable)
    .innerJoin(mojiMoriSubjectsTable, eq(mojiMoriProgressTable.subjectId, mojiMoriSubjectsTable.id))
    .where(and(eq(mojiMoriProgressTable.userId, userId), gte(mojiMoriProgressTable.unlockedAt, since)))
    .orderBy(desc(mojiMoriProgressTable.unlockedAt))
    .limit(10);
  const tallyRows = await db
    .select({
      subjectId: mojiMoriReviewsTable.subjectId,
      total: sql<number>`count(*)::int`,
      correct: sql<number>`count(*) filter (where ${mojiMoriReviewsTable.correct})::int`,
    })
    .from(mojiMoriReviewsTable)
    .where(and(eq(mojiMoriReviewsTable.userId, userId), eq(mojiMoriReviewsTable.kind, "review")))
    .groupBy(mojiMoriReviewsTable.subjectId);
  const criticalIds = tallyRows
    .map((row) => ({
      id: row.subjectId,
      total: Number(row.total),
      correct: Number(row.correct),
    }))
    .filter((stats) => stats.total >= 4 && stats.correct / stats.total < 0.75)
    .sort((a, b) => a.correct / a.total - b.correct / b.total)
    .slice(0, 10);
  const subjects = criticalIds.length
    ? await db
        .select({
          id: mojiMoriSubjectsTable.id,
          characters: mojiMoriSubjectsTable.characters,
          objectType: mojiMoriSubjectsTable.objectType,
        })
        .from(mojiMoriSubjectsTable)
        .where(inArray(mojiMoriSubjectsTable.id, criticalIds.map((row) => row.id)))
    : [];
  const byId = new Map(subjects.map((row) => [row.id, row]));
  return {
    cooked,
    unlocked,
    critical: criticalIds.flatMap((stats) => {
      const subject = byId.get(stats.id);
      return subject
        ? [{ ...subject, percent: Math.round((stats.correct / stats.total) * 1000) / 10 }]
        : [];
    }),
  };
}

export async function subjectAnswerStats(userId: number, subjectId: number) {
  const [row] = await db
    .select({
      meaningCorrect: mojiMoriProgressTable.meaningCorrect,
      meaningIncorrect: mojiMoriProgressTable.meaningIncorrect,
      meaningCurrentStreak: mojiMoriProgressTable.meaningCurrentStreak,
      meaningMaxStreak: mojiMoriProgressTable.meaningMaxStreak,
      readingCorrect: mojiMoriProgressTable.readingCorrect,
      readingIncorrect: mojiMoriProgressTable.readingIncorrect,
      readingCurrentStreak: mojiMoriProgressTable.readingCurrentStreak,
      readingMaxStreak: mojiMoriProgressTable.readingMaxStreak,
    })
    .from(mojiMoriProgressTable)
    .where(
      and(eq(mojiMoriProgressTable.userId, userId), eq(mojiMoriProgressTable.subjectId, subjectId)),
    )
    .limit(1);
  const empty = { correct: 0, total: 0, currentStreak: 0, longestStreak: 0 };
  if (!row) return { meaning: empty, reading: empty };
  return {
    meaning: {
      correct: row.meaningCorrect,
      total: row.meaningCorrect + row.meaningIncorrect,
      currentStreak: row.meaningCurrentStreak,
      longestStreak: row.meaningMaxStreak,
    },
    reading: {
      correct: row.readingCorrect,
      total: row.readingCorrect + row.readingIncorrect,
      currentStreak: row.readingCurrentStreak,
      longestStreak: row.readingMaxStreak,
    },
  };
}

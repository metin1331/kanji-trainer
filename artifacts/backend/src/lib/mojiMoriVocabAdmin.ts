/** Admin vocabulary editing: input parsing and kanji checks. No database access here. */

export const MIN_LEVEL = 1;
export const MAX_LEVEL = 60;

export const AUX_MEANING_TYPES = ["whitelist", "blacklist"] as const;

export type VocabMeaning = { meaning: string; primary: boolean; acceptedAnswer: boolean };
export type VocabAuxMeaning = { meaning: string; type: string };
export type VocabReading = { reading: string; primary: boolean; acceptedAnswer: boolean };
export type VocabSentence = { ja: string; en: string };

export type VocabularyInput = {
  characters: string;
  slug: string;
  level: number;
  lessonPosition: number;
  meanings: VocabMeaning[];
  auxiliaryMeanings: VocabAuxMeaning[];
  readings: VocabReading[];
  partsOfSpeech: string[];
  meaningMnemonic: string;
  meaningHint: string;
  readingMnemonic: string;
  readingHint: string;
  contextSentences: VocabSentence[];
};

export type ParseResult =
  | { ok: true; value: VocabularyInput }
  | { ok: false; error: string };

/** Marks that sit inside words but are never kanji cards of their own. */
const NOT_A_CARD = new Set(["々", "〆", "ヶ"]);
const HAN = /\p{Script=Han}/u;
const KANA_READING = /^[\p{Script=Hiragana}\p{Script=Katakana}ー・\s]+$/u;

/** Kanji in the word, in order of first appearance, without repeats. */
export function kanjiCharacters(text: string): string[] {
  const seen: string[] = [];
  for (const char of text) {
    if (NOT_A_CARD.has(char) || !HAN.test(char)) continue;
    if (!seen.includes(char)) seen.push(char);
  }
  return seen;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function list(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is Record<string, unknown> => item != null && typeof item === "object",
  );
}

function int(value: unknown): number | null {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isInteger(n) ? n : null;
}

/** Exactly one primary entry: keeps the first marked one, or the first entry. */
function onePrimary<T extends { primary: boolean }>(items: T[]): T[] {
  const index = Math.max(0, items.findIndex((item) => item.primary));
  return items.map((item, i) => ({ ...item, primary: i === index }));
}

function unique<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const k = key(item);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function parseVocabularyInput(body: unknown): ParseResult {
  const raw = body && typeof body === "object" ? (body as Record<string, unknown>) : {};

  const characters = text(raw.characters);
  if (!characters) return { ok: false, error: "Characters are required" };
  if (kanjiCharacters(characters).length === 0) {
    return { ok: false, error: "The word must contain at least one kanji" };
  }

  const level = int(raw.level);
  if (level == null || level < MIN_LEVEL || level > MAX_LEVEL) {
    return { ok: false, error: `Level must be between ${MIN_LEVEL} and ${MAX_LEVEL}` };
  }

  const lessonPosition = raw.lessonPosition == null || raw.lessonPosition === "" ? 0 : int(raw.lessonPosition);
  if (lessonPosition == null || lessonPosition < 0) {
    return { ok: false, error: "Lesson position must be 0 or more" };
  }

  const meanings = unique(
    list(raw.meanings)
      .map((item) => ({
        meaning: text(item.meaning),
        primary: item.primary === true,
        acceptedAnswer: item.acceptedAnswer !== false,
      }))
      .filter((item) => item.meaning),
    (item) => item.meaning.toLowerCase(),
  );
  if (meanings.length === 0) return { ok: false, error: "At least one meaning is required" };

  const readings = unique(
    list(raw.readings)
      .map((item) => ({
        reading: text(item.reading),
        primary: item.primary === true,
        acceptedAnswer: item.acceptedAnswer !== false,
      }))
      .filter((item) => item.reading),
    (item) => item.reading,
  );
  if (readings.length === 0) return { ok: false, error: "At least one reading is required" };
  const badReading = readings.find((item) => !KANA_READING.test(item.reading));
  if (badReading) {
    return { ok: false, error: `Reading "${badReading.reading}" must be written in kana` };
  }

  const auxiliaryMeanings = unique(
    list(raw.auxiliaryMeanings)
      .map((item) => ({ meaning: text(item.meaning), type: text(item.type) }))
      .filter((item) => item.meaning),
    (item) => `${item.type}:${item.meaning.toLowerCase()}`,
  );
  const badAux = auxiliaryMeanings.find(
    (item) => !(AUX_MEANING_TYPES as readonly string[]).includes(item.type),
  );
  if (badAux) return { ok: false, error: "Auxiliary meaning type must be whitelist or blacklist" };

  const partsOfSpeech = unique(
    (Array.isArray(raw.partsOfSpeech) ? raw.partsOfSpeech : []).map(text).filter(Boolean),
    (item) => item.toLowerCase(),
  );

  const contextSentences = list(raw.contextSentences)
    .map((item) => ({ ja: text(item.ja), en: text(item.en) }))
    .filter((item) => item.ja || item.en);
  if (contextSentences.some((item) => !item.ja || !item.en)) {
    return { ok: false, error: "Each context sentence needs both Japanese and English" };
  }

  return {
    ok: true,
    value: {
      characters,
      slug: text(raw.slug) || characters,
      level,
      lessonPosition,
      meanings: onePrimary(meanings),
      auxiliaryMeanings,
      readings: onePrimary(readings),
      partsOfSpeech,
      meaningMnemonic: text(raw.meaningMnemonic),
      meaningHint: text(raw.meaningHint),
      readingMnemonic: text(raw.readingMnemonic),
      readingHint: text(raw.readingHint),
      contextSentences,
    },
  };
}

/** Kanji of the word that have no kanji card in the catalog. */
export function missingKanji(characters: string, known: Iterable<string>): string[] {
  const have = new Set(known);
  return kanjiCharacters(characters).filter((char) => !have.has(char));
}

/** Audio stays only for readings the word still has. */
export function keepAudiosForReadings<T extends { metadata: Record<string, unknown> }>(
  audios: T[],
  readings: { reading: string }[],
): T[] {
  const allowed = new Set(readings.map((item) => item.reading));
  return audios.filter((audio) => {
    const said = audio.metadata?.pronunciation;
    return typeof said !== "string" || allowed.has(said);
  });
}

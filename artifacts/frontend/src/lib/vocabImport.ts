/**
 * Copy-paste import for the admin vocabulary form: the prompt an AI agent gets,
 * and a forgiving parser for the JSON it sends back.
 */

export type ImportMeaning = { meaning: string; primary: boolean; acceptedAnswer: boolean };
export type ImportAuxMeaning = { meaning: string; type: string };
export type ImportReading = { reading: string; primary: boolean; acceptedAnswer: boolean };
export type ImportSentence = { ja: string; en: string };

/** Fields found in the pasted text. Missing keys stay undefined so the form keeps its value. */
export type VocabImport = {
  characters?: string;
  level?: number;
  lessonPosition?: number;
  meanings?: ImportMeaning[];
  auxiliaryMeanings?: ImportAuxMeaning[];
  readings?: ImportReading[];
  partsOfSpeech?: string[];
  meaningMnemonic?: string;
  meaningHint?: string;
  readingMnemonic?: string;
  readingHint?: string;
  contextSentences?: ImportSentence[];
};

export type ImportResult = { ok: true; value: VocabImport } | { ok: false; error: string };

export type PromptKanji = {
  characters: string | null;
  primaryMeaning?: string;
  readings?: { reading: string; type?: string; primary: boolean }[];
};

export const WORD_PLACEHOLDER = "[WRITE THE WORD HERE]";

function kanjiLine(item: PromptKanji): string {
  const readings = (item.readings ?? [])
    .map((r) => `${r.reading}${r.type ? ` (${r.type})` : ""}${r.primary ? " *" : ""}`)
    .join(", ");
  return `- ${item.characters} = "${item.primaryMeaning ?? ""}"${readings ? `; readings: ${readings}` : ""}`;
}

/** Prompt for an AI agent. With a word, it names it and the app's own kanji meanings. */
export function buildVocabPrompt(word?: string, kanji: PromptKanji[] = []): string {
  const target = word?.trim() || WORD_PLACEHOLDER;
  const kanjiBlock = kanji.length
    ? `\nThe kanji in this word are already in the app under these names. Use exactly these names when you refer to a kanji (* = the reading the app teaches first):\n${kanji.map(kanjiLine).join("\n")}\n`
    : "";
  return `You are writing one vocabulary card for a Japanese kanji study app (in the style of radical → kanji → vocabulary mnemonics).

Word: ${target}
${kanjiBlock}
Reply with ONE JSON object and nothing else (no extra text). Use exactly these keys:

{
  "characters": "the word as written, e.g. 私生活",
  "meanings": [
    { "meaning": "Main English meaning, Title Case", "primary": true, "acceptedAnswer": true },
    { "meaning": "Another accepted meaning", "primary": false, "acceptedAnswer": true }
  ],
  "auxiliaryMeanings": [
    { "meaning": "an answer to accept silently, e.g. a common synonym", "type": "whitelist" },
    { "meaning": "a wrong answer learners often give, e.g. a kanji's meaning alone", "type": "blacklist" }
  ],
  "readings": [
    { "reading": "the reading in hiragana", "primary": true, "acceptedAnswer": true }
  ],
  "partsOfSpeech": ["noun"],
  "meaningMnemonic": "Explanation of the meaning",
  "meaningHint": "Short extra hint for the meaning, or empty string",
  "readingMnemonic": "Explanation of the reading",
  "readingHint": "Short extra hint for the reading, or empty string",
  "contextSentences": [
    { "ja": "Natural Japanese sentence using the word.", "en": "English translation." }
  ]
}

Rules:
- Exactly one meaning and one reading have "primary": true. Give 1–4 meanings; put the most common one first.
- Readings are hiragana only (katakana only if the word itself is written that way). No romaji.
- partsOfSpeech uses lowercase English labels such as: noun, suru verb, godan verb, ichidan verb, transitive verb, intransitive verb, い adjective, な adjective, の adjective, adverb, expression, numeral, counter, suffix, prefix, proper noun.
- meaningMnemonic: 1–3 short, friendly sentences that build the meaning from the meanings of its kanji. Wrap kanji meanings in <kanji>…</kanji>, the word's own meaning in <vocabulary>…</vocabulary> and other Japanese text in <ja>…</ja>. Example: "You've seen <ja>生活</ja> before, right? So what about the "life" of <kanji>I</kanji>? Whose life is that? Why, that's my own <vocabulary>personal life</vocabulary>."
- readingMnemonic: say how the reading comes from the kanji readings. Wrap readings in <reading>…</reading>. If it is a regular on'yomi jukugo, say so briefly; if a reading is unusual (rendaku, kun'yomi, irregular), explain how to remember it.
- contextSentences: 3 sentences, simple to intermediate, natural modern Japanese, each with an accurate English translation.
- Do not include "level"; the app sets it.`;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
}

function pick(raw: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) if (raw[key] !== undefined) return raw[key];
  return undefined;
}

function toList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") return value.split(/[,、;]/);
  return [];
}

function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** Exactly one primary: the first marked one, else the first entry. */
function onePrimary<T extends { primary: boolean }>(items: T[]): T[] {
  const index = Math.max(0, items.findIndex((item) => item.primary));
  return items.map((item, i) => ({ ...item, primary: i === index }));
}

function meaningsOf(value: unknown): ImportMeaning[] {
  const items = toList(value)
    .map((item) => {
      if (typeof item === "string") return { meaning: item.trim(), primary: false, acceptedAnswer: true };
      if (!item || typeof item !== "object") return null;
      const raw = item as Record<string, unknown>;
      return {
        meaning: text(pick(raw, "meaning", "text", "value")),
        primary: flag(raw.primary, false),
        acceptedAnswer: flag(pick(raw, "acceptedAnswer", "accepted_answer", "accepted"), true),
      };
    })
    .filter((item): item is ImportMeaning => !!item && !!item.meaning);
  return onePrimary(items);
}

function readingsOf(value: unknown): ImportReading[] {
  const items = toList(value)
    .map((item) => {
      if (typeof item === "string") return { reading: item.trim(), primary: false, acceptedAnswer: true };
      if (!item || typeof item !== "object") return null;
      const raw = item as Record<string, unknown>;
      return {
        reading: text(pick(raw, "reading", "kana", "text", "value")),
        primary: flag(raw.primary, false),
        acceptedAnswer: flag(pick(raw, "acceptedAnswer", "accepted_answer", "accepted"), true),
      };
    })
    .filter((item): item is ImportReading => !!item && !!item.reading);
  return onePrimary(items);
}

function auxOf(value: unknown): ImportAuxMeaning[] {
  return toList(value)
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const raw = item as Record<string, unknown>;
      const type = text(raw.type).toLowerCase();
      return {
        meaning: text(raw.meaning),
        type: type === "blacklist" || type === "blocked" ? "blacklist" : "whitelist",
      };
    })
    .filter((item): item is ImportAuxMeaning => !!item && !!item.meaning);
}

function sentencesOf(value: unknown): ImportSentence[] {
  return toList(value)
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const raw = item as Record<string, unknown>;
      return {
        ja: text(pick(raw, "ja", "japanese", "jp")),
        en: text(pick(raw, "en", "english", "translation")),
      };
    })
    .filter((item): item is ImportSentence => !!item && !!(item.ja || item.en));
}

/** The JSON object inside a reply that may have code fences or words around it. */
function extractObject(input: string): string | null {
  const fenced = input.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1]! : input;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  return start === -1 || end <= start ? null : body.slice(start, end + 1);
}

export function parseVocabImport(input: string): ImportResult {
  const json = extractObject(input);
  if (!json) return { ok: false, error: "no-json" };
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    // Chat apps sometimes turn the JSON's own quotes into curly ones.
    try {
      data = JSON.parse(json.replace(/[“”]/g, '"'));
    } catch {
      return { ok: false, error: "bad-json" };
    }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { ok: false, error: "bad-json" };
  const root = data as Record<string, unknown>;
  // Accept a source-style dump too: { "data": { ... } }.
  const raw =
    root.data && typeof root.data === "object" && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;

  const value: VocabImport = {};
  const characters = text(pick(raw, "characters", "word", "kanji"));
  if (characters) value.characters = characters;

  const level = Number(pick(raw, "level"));
  if (Number.isInteger(level) && level >= 1 && level <= 60) value.level = level;
  const position = Number(pick(raw, "lessonPosition", "lesson_position"));
  if (Number.isInteger(position) && position >= 0) value.lessonPosition = position;

  const meanings = meaningsOf(pick(raw, "meanings"));
  if (meanings.length) value.meanings = meanings;
  const readings = readingsOf(pick(raw, "readings", "reading"));
  if (readings.length) value.readings = readings;
  const aux = pick(raw, "auxiliaryMeanings", "auxiliary_meanings");
  if (aux !== undefined) value.auxiliaryMeanings = auxOf(aux);
  const pos = pick(raw, "partsOfSpeech", "parts_of_speech", "wordType");
  if (pos !== undefined) value.partsOfSpeech = toList(pos).map(text).filter(Boolean);
  const sentences = pick(raw, "contextSentences", "context_sentences");
  if (sentences !== undefined) value.contextSentences = sentencesOf(sentences);

  const strings = [
    ["meaningMnemonic", "meaning_mnemonic"],
    ["meaningHint", "meaning_hint"],
    ["readingMnemonic", "reading_mnemonic"],
    ["readingHint", "reading_hint"],
  ] as const;
  for (const [camel, snake] of strings) {
    const found = pick(raw, camel, snake);
    if (found !== undefined) value[camel] = text(found);
  }

  if (!value.characters && !value.meanings && !value.readings) return { ok: false, error: "empty" };
  return { ok: true, value };
}

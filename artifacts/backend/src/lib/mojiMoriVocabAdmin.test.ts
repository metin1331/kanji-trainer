import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  kanjiCharacters,
  keepAudiosForReadings,
  missingKanji,
  parseVocabularyInput,
} from "./mojiMoriVocabAdmin.ts";

const base = {
  characters: "私生活",
  level: 12,
  meanings: [
    { meaning: "Personal Life", primary: true, acceptedAnswer: true },
    { meaning: "Private Life", primary: false, acceptedAnswer: true },
  ],
  readings: [{ reading: "しせいかつ", primary: true, acceptedAnswer: true }],
  partsOfSpeech: ["noun"],
  contextSentences: [{ ja: "私生活のストレスが大きい。", en: "Stress from my private life is big." }],
};

describe("kanjiCharacters", () => {
  it("lists kanji in order without repeats or kana", () => {
    assert.deepEqual(kanjiCharacters("私生活"), ["私", "生", "活"]);
    assert.deepEqual(kanjiCharacters("人々"), ["人"]);
    assert.deepEqual(kanjiCharacters("食べ物を食べる"), ["食", "物"]);
  });
});

describe("missingKanji", () => {
  it("names kanji without a card", () => {
    assert.deepEqual(missingKanji("私生活", ["私", "活"]), ["生"]);
    assert.deepEqual(missingKanji("私生活", ["私", "生", "活"]), []);
  });
});

describe("parseVocabularyInput", () => {
  it("accepts a full word and defaults the slug", () => {
    const result = parseVocabularyInput(base);
    assert.ok(result.ok);
    assert.equal(result.value.slug, "私生活");
    assert.equal(result.value.lessonPosition, 0);
  });

  it("keeps exactly one primary meaning and reading", () => {
    const result = parseVocabularyInput({
      ...base,
      meanings: [
        { meaning: "A", primary: false },
        { meaning: "B", primary: true },
        { meaning: "C", primary: true },
      ],
      readings: [{ reading: "し", primary: false }],
    });
    assert.ok(result.ok);
    assert.deepEqual(result.value.meanings.map((m) => m.primary), [false, true, false]);
    assert.equal(result.value.readings[0].primary, true);
  });

  it("rejects bad input", () => {
    assert.equal(parseVocabularyInput({ ...base, characters: "" }).ok, false);
    assert.equal(parseVocabularyInput({ ...base, characters: "たべる" }).ok, false);
    assert.equal(parseVocabularyInput({ ...base, level: 61 }).ok, false);
    assert.equal(parseVocabularyInput({ ...base, level: 0 }).ok, false);
    assert.equal(parseVocabularyInput({ ...base, meanings: [{ meaning: " " }] }).ok, false);
    assert.equal(parseVocabularyInput({ ...base, readings: [] }).ok, false);
    assert.equal(parseVocabularyInput({ ...base, readings: [{ reading: "shi" }] }).ok, false);
    assert.equal(
      parseVocabularyInput({ ...base, contextSentences: [{ ja: "文", en: "" }] }).ok,
      false,
    );
    assert.equal(
      parseVocabularyInput({ ...base, auxiliaryMeanings: [{ meaning: "x", type: "maybe" }] }).ok,
      false,
    );
  });
});

describe("keepAudiosForReadings", () => {
  it("drops audio for readings that were removed", () => {
    const audios = [
      { url: "a", metadata: { pronunciation: "しせいかつ" } },
      { url: "b", metadata: { pronunciation: "わたくしせいかつ" } },
      { url: "c", metadata: {} },
    ];
    const kept = keepAudiosForReadings(audios, [{ reading: "しせいかつ" }]);
    assert.deepEqual(kept.map((a) => a.url), ["a", "c"]);
  });
});

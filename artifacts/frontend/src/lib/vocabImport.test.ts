import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildVocabPrompt, parseVocabImport, WORD_PLACEHOLDER } from "./vocabImport.ts";

const reply = `Sure! Here it is:
\`\`\`json
{
  "characters": "読書",
  "meanings": [
    { "meaning": "Reading", "primary": true, "acceptedAnswer": true },
    { "meaning": "Reading Books", "primary": false, "acceptedAnswer": true }
  ],
  "auxiliaryMeanings": [{ "meaning": "Read", "type": "blacklist" }],
  "readings": [{ "reading": "どくしょ", "primary": true, "acceptedAnswer": true }],
  "partsOfSpeech": ["noun", "suru verb"],
  "meaningMnemonic": "When you <kanji>read</kanji> a <kanji>write</kanji>, that's “reading”.",
  "meaningHint": "",
  "readingMnemonic": "Regular on'yomi: <reading>どく</reading> + <reading>しょ</reading>.",
  "readingHint": "",
  "contextSentences": [{ "ja": "趣味は読書です。", "en": "My hobby is reading." }]
}
\`\`\``;

describe("parseVocabImport", () => {
  it("reads a fenced JSON reply with text around it", () => {
    const result = parseVocabImport(reply);
    assert.ok(result.ok);
    assert.equal(result.value.characters, "読書");
    assert.deepEqual(result.value.meanings?.map((m) => m.primary), [true, false]);
    assert.deepEqual(result.value.partsOfSpeech, ["noun", "suru verb"]);
    assert.equal(result.value.auxiliaryMeanings?.[0]?.type, "blacklist");
    assert.match(result.value.meaningMnemonic ?? "", /“reading”/);
    assert.equal(result.value.level, undefined);
  });

  it("accepts loose shapes: strings, snake_case and curly JSON quotes", () => {
    const result = parseVocabImport(
      '{“word”: “人生”, “meanings”: [“Human Life”, “Life”], “reading”: “じんせい”, “parts_of_speech”: “noun”, “level”: 4}',
    );
    assert.ok(result.ok);
    assert.equal(result.value.characters, "人生");
    assert.deepEqual(result.value.meanings?.map((m) => [m.meaning, m.primary]), [
      ["Human Life", true],
      ["Life", false],
    ]);
    assert.equal(result.value.readings?.[0]?.reading, "じんせい");
    assert.deepEqual(result.value.partsOfSpeech, ["noun"]);
    assert.equal(result.value.level, 4);
  });

  it("reads a source-style dump with snake_case keys", () => {
    const result = parseVocabImport(
      JSON.stringify({
        object: "vocabulary",
        data: {
          characters: "私生活",
          meanings: [{ meaning: "Personal Life", primary: true, accepted_answer: true }],
          readings: [{ reading: "しせいかつ", primary: true, accepted_answer: true }],
          meaning_mnemonic: "m",
          context_sentences: [{ ja: "文", en: "s" }],
        },
      }),
    );
    assert.ok(result.ok);
    assert.equal(result.value.characters, "私生活");
    assert.equal(result.value.meaningMnemonic, "m");
    assert.equal(result.value.contextSentences?.length, 1);
  });

  it("explains what went wrong", () => {
    assert.deepEqual(parseVocabImport("no json here"), { ok: false, error: "no-json" });
    assert.deepEqual(parseVocabImport("{ broken"), { ok: false, error: "no-json" });
    assert.deepEqual(parseVocabImport('{"a": }'), { ok: false, error: "bad-json" });
    assert.deepEqual(parseVocabImport('{"foo": 1}'), { ok: false, error: "empty" });
  });
});

describe("buildVocabPrompt", () => {
  it("leaves a placeholder without a word", () => {
    assert.match(buildVocabPrompt(), new RegExp(WORD_PLACEHOLDER.replace(/[[\]]/g, "\\$&")));
  });

  it("names the word and the app's kanji meanings", () => {
    const prompt = buildVocabPrompt("私生活", [
      { characters: "私", primaryMeaning: "I", readings: [{ reading: "し", type: "onyomi", primary: true }] },
    ]);
    assert.match(prompt, /Word: 私生活/);
    assert.match(prompt, /- 私 = "I"; readings: し \(onyomi\) \*/);
  });
});

/** Prompt for an AI agent that writes a table the Bulk add words dialog can read. */

export const WORDS_PLACEHOLDER = "[WRITE YOUR WORDS HERE, ONE PER LINE, e.g. 原料（げんりょう）]";

export function buildBulkImportPrompt(categoryNames: string[] = []): string {
  const categories = categoryNames.map((name) => name.trim()).filter(Boolean);
  const categoryRule = categories.length
    ? `- categories: pick 0–2 that fit from this list only, written exactly as shown, in square brackets, e.g. [${categories[0]}]. Leave the cell empty if none fit. My categories: ${categories.join(", ")}.`
    : "- categories: leave the cell empty.";

  return `You are making flashcards for my Japanese vocabulary notebook app. Write ONE HTML table with one row per word below. I will paste the table into the app, so follow the format exactly.

Words:
${WORDS_PLACEHOLDER}

Reply with only the table, inside a single \`\`\`html code block. No text before or after it.

The table starts with this header row (keep it exactly):
<table border="1" cellpadding="6" cellspacing="0">
  <thead>
    <tr>
      <th class="word">Kelime</th>
      <th class="pronunciation">Okunuşu</th>
      <th class="meaning">Anlamı</th>
      <th class="jlpt">JLPT</th>
      <th class="categories">Kategoriler</th>
      <th class="synonyms">Eş anlamlılar</th>
      <th class="description">Örnekler</th>
    </tr>
  </thead>
  <tbody>
    ...one <tr> per word...
  </tbody>
</table>

Each word row looks like this example (加える):
<tr>
  <td class="word">加える</td>
  <td class="pronunciation">くわえる (kuwaeru)</td>
  <td class="meaning">Eklemek, katmak | To add, to include</td>
  <td class="jlpt">N3</td>
  <td class="categories"></td>
  <td class="synonyms">[足す・追加する]</td>
  <td class="description">
    <div class="example" data-order="1">
      <div class="sentence--target">スープに<ruby>塩<rt>しお</rt></ruby>を<span class="word--hidden"><ruby>加<rt>くわ</rt></ruby>えて</span>ください。</div>
      <div class="sentence--line">--&gt; Suupu ni shio o <span class="word--highlight">kuwaete</span> kudasai.</div>
      <div class="sentence--line">--&gt; Lütfen çorbaya tuz <span class="word--highlight">ekleyin</span>.</div>
      <div class="sentence--line">--&gt; Please <span class="word--highlight">add</span> salt to the soup.</div>
    </div>
    <div class="example" data-order="2">...</div>
    <div class="example" data-order="3">...</div>
  </td>
</tr>

Rules for each cell:
- word: the word in its dictionary form, exactly as I wrote it (without the reading in brackets).
- pronunciation: the reading in hiragana, then romaji (Hepburn, long vowels as ou/uu/ei) in brackets, e.g. げんりょう (genryou).
- meaning: "<Turkish meanings> | <English meanings>" with no "TR:" or "EN:" labels, 1–3 meanings each, separated by commas, e.g. Tahmin, öngörü | Prediction, expectation.
- jlpt: N5, N4, N3, N2 or N1 if the word is on the usual JLPT lists; otherwise leave the cell empty.
${categoryRule}
- synonyms: 1–3 Japanese words with a similar meaning in square brackets, separated by ・, e.g. [材料・素材]. Leave empty if there is no good one.
- description: exactly 3 examples, data-order 1, 2 and 3.

Rules for each example:
- sentence--target: one natural, modern Japanese sentence (simple to intermediate) that uses the word.
- Put the word, in the form the sentence uses (e.g. 加えて, 負けた, 投げ捨てない), inside <span class="word--hidden">…</span>. Only the word itself goes in this span: no particles, no です.
- Inside the hidden span, give every kanji its reading with <ruby>漢字<rt>かな</rt></ruby>; okurigana stays outside the ruby, e.g. <ruby>加<rt>くわ</rt></ruby>えて. A compound written only in kanji can have one ruby, e.g. <ruby>原料<rt>げんりょう</rt></ruby>.
- Also give the other kanji in the sentence ruby readings the same way.
- Then exactly 3 sentence--line divs, each starting with --&gt; : first the romaji of the sentence, then a natural Turkish translation, then a natural English translation.
- In each of the 3 lines, wrap the part that matches the word in <span class="word--highlight">…</span>. The highlighted text must appear in that line exactly as written.
- Use different situations in the 3 examples so they show how the word is used.
- Escape the arrow as --&gt; and close every tag.`;
}

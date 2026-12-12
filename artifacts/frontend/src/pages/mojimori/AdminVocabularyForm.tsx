import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ClipboardCopy, Plus, Sparkles, Trash2, X } from "lucide-react";
import { isRomaji, toKana } from "wanakana";
import { useTranslation } from "../../i18n/I18nProvider";
import { useConfirm } from "../../components/ConfirmProvider";
import { buildVocabPrompt, parseVocabImport, type VocabImport } from "../../lib/vocabImport";
import {
  fetchAdminVocabulary,
  useAdminKanjiCheck,
  useAdminVocabularyDetail,
  useSaveAdminVocabulary,
  type AdminVocabAuxMeaning,
  type AdminVocabDetail,
  type AdminVocabInput,
  type AdminVocabMeaning,
  type AdminVocabReading,
  type AdminVocabSentence,
} from "../../hooks/useMojiMoriAdmin";

const EMPTY: AdminVocabInput = {
  characters: "",
  slug: "",
  level: 1,
  lessonPosition: 0,
  meanings: [{ meaning: "", primary: true, acceptedAnswer: true }],
  auxiliaryMeanings: [],
  readings: [{ reading: "", primary: true, acceptedAnswer: true }],
  partsOfSpeech: [],
  meaningMnemonic: "",
  meaningHint: "",
  readingMnemonic: "",
  readingHint: "",
  contextSentences: [],
};

function fromDetail(detail: AdminVocabDetail): AdminVocabInput {
  return {
    characters: detail.characters ?? "",
    slug: detail.slug,
    level: detail.level,
    lessonPosition: detail.lessonPosition,
    meanings: detail.meanings.length ? detail.meanings : EMPTY.meanings,
    auxiliaryMeanings: detail.auxiliaryMeanings,
    readings: detail.readings.length ? detail.readings : EMPTY.readings,
    partsOfSpeech: detail.partsOfSpeech,
    meaningMnemonic: detail.meaningMnemonic,
    meaningHint: detail.meaningHint,
    readingMnemonic: detail.readingMnemonic,
    readingHint: detail.readingHint,
    contextSentences: detail.contextSentences,
  };
}

function replaceAt<T>(items: T[], index: number, next: T): T[] {
  return items.map((item, i) => (i === index ? next : item));
}

function removeAt<T>(items: T[], index: number): T[] {
  return items.filter((_, i) => i !== index);
}

/** Moves the primary flag to `index`, keeping one primary row. */
function makePrimary<T extends { primary: boolean }>(items: T[], index: number): T[] {
  return items.map((item, i) => ({ ...item, primary: i === index }));
}

function removeKeepingPrimary<T extends { primary: boolean }>(items: T[], index: number): T[] {
  const next = removeAt(items, index);
  if (next.length && !next.some((item) => item.primary)) next[0] = { ...next[0], primary: true };
  return next;
}

/** Create or edit one vocabulary card. `id` null creates a new one. */
export function AdminVocabularyForm({ id, onClose }: { id: number | null; onClose: () => void }) {
  const { t } = useTranslation();
  const backdropRef = useRef<HTMLDivElement>(null);
  const detail = useAdminVocabularyDetail(id);
  const save = useSaveAdminVocabulary();
  const [form, setForm] = useState<AdminVocabInput | null>(id == null ? EMPTY : null);
  const [posText, setPosText] = useState("");
  const [charactersDraft, setCharactersDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const confirm = useConfirm();
  // A new word takes the highest level of its kanji until a level is typed or imported.
  const [levelAuto, setLevelAuto] = useState(id == null);
  const [positionTouched, setPositionTouched] = useState(false);
  const [importNote, setImportNote] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (form || !detail.data) return;
    const next = fromDetail(detail.data);
    setForm(next);
    setPosText(next.partsOfSpeech.join(", "));
    setCharactersDraft(next.characters);
  }, [detail.data, form]);

  // Wait a moment after typing before asking which kanji exist.
  const [checkText, setCheckText] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setCheckText(charactersDraft), 250);
    return () => window.clearTimeout(timer);
  }, [charactersDraft]);
  const check = useAdminKanjiCheck(checkText, id);
  const checkCurrent = check.data && checkText.trim() === charactersDraft.trim() && !check.isFetching;
  const missing = checkCurrent ? check.data!.missing : [];
  const duplicateId = checkCurrent ? check.data!.duplicateId : null;
  const noKanji = checkCurrent && check.data!.kanji.length === 0 && missing.length === 0;
  const kanji = checkCurrent ? check.data!.kanji : [];
  const autoLevel = kanji.length ? Math.max(...kanji.map((item) => item.level)) : null;

  useEffect(() => {
    if (levelAuto && autoLevel != null) {
      setForm((current) => (current && current.level !== autoLevel ? { ...current, level: autoLevel } : current));
    }
  }, [levelAuto, autoLevel]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      // The confirm dialog handles its own Escape.
      if (event.key === "Escape" && !document.querySelector("[role=alertdialog]")) onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function patch(next: Partial<AdminVocabInput>) {
    setForm((current) => (current ? { ...current, ...next } : current));
  }

  // Creating a word that exists turns into an update of that word, after a confirm.
  const updatesExisting = id == null && duplicateId != null;
  const blocked =
    !form || !charactersDraft.trim() || !checkCurrent || missing.length > 0 || (duplicateId != null && id != null) || noKanji;

  function applyImport(value: VocabImport) {
    if (value.characters) setCharactersDraft(value.characters);
    if (value.partsOfSpeech) setPosText(value.partsOfSpeech.join(", "));
    if (value.level != null) setLevelAuto(false);
    if (value.lessonPosition != null) setPositionTouched(true);
    setForm((current) => {
      if (!current) return current;
      const next = { ...current };
      for (const key of Object.keys(value) as (keyof VocabImport)[]) {
        if (key === "characters" || value[key] === undefined) continue;
        (next as Record<string, unknown>)[key] = value[key];
      }
      if (!next.meanings.length) next.meanings = EMPTY.meanings;
      if (!next.readings.length) next.readings = EMPTY.readings;
      return next;
    });
  }

  function importText(raw: string) {
    if (!raw.trim()) return false;
    const result = parseVocabImport(raw);
    if (!result.ok) {
      setImportNote({ ok: false, text: t(`mojimori.admin.import.${result.error}`) });
      return false;
    }
    applyImport(result.value);
    setImportNote({ ok: true, text: t("mojimori.admin.import.filled") });
    return true;
  }

  async function submit() {
    if (!form || blocked) return;
    setError(null);
    const characters = charactersDraft.trim();
    let targetId = id;
    let level = form.level;
    let lessonPosition = form.lessonPosition;
    let slug = id == null || characters !== (detail.data?.characters ?? "") ? characters : form.slug;
    if (updatesExisting) {
      const ok = await confirm({
        title: t("mojimori.admin.existsTitle"),
        message: t("mojimori.admin.existsMessage", { word: characters, id: duplicateId! }),
        confirmLabel: t("mojimori.admin.updateExisting"),
      });
      if (!ok) return;
      try {
        const existing = await fetchAdminVocabulary(duplicateId!);
        targetId = existing.id;
        slug = existing.slug;
        if (levelAuto) level = existing.level;
        if (!positionTouched) lessonPosition = existing.lessonPosition;
      } catch (err) {
        setError(err instanceof Error ? err.message : t("mojimori.admin.saveFailed"));
        return;
      }
    }
    const input: AdminVocabInput = {
      ...form,
      characters,
      level,
      lessonPosition,
      slug,
      partsOfSpeech: posText
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
      readings: form.readings.map((item) => ({ ...item, reading: kanaOf(item.reading) })),
    };
    try {
      await save.mutateAsync({ id: targetId, input });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("mojimori.admin.saveFailed"));
    }
  }

  const host = document.querySelector(".moji-mori") ?? document.body;
  return createPortal(
    <div
      ref={backdropRef}
      className="mm-custom-backdrop"
      onClick={(event) => {
        if (event.target === backdropRef.current) onClose();
      }}
    >
      <div
        className="modal-sheet mm-custom-modal moji-admin-form flex max-h-[92vh] flex-col"
        role="dialog"
        aria-modal="true"
        aria-labelledby="moji-admin-form-title"
      >
        <div className="mb-4 flex shrink-0 items-center justify-between gap-3">
          <h2 id="moji-admin-form-title" className="text-lg font-bold text-[var(--color-ink)]">
            {id == null ? t("mojimori.admin.newTitle") : t("mojimori.admin.editTitle", { id })}
          </h2>
          <button type="button" className="mm-custom-modal__close" onClick={onClose} aria-label={t("common.close")}>
            <X size={18} />
          </button>
        </div>

        {!form ? (
          <p className="moji-admin__empty">
            {detail.isError ? detail.error.message : t("mojimori.admin.loading")}
          </p>
        ) : (
          <form
            className="min-h-0 flex-1 space-y-5 overflow-y-auto pr-0.5"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <AiImport
              prompt={buildVocabPrompt(charactersDraft, kanji)}
              note={importNote}
              onImport={importText}
            />

            <section className="moji-admin-form__section">
              <h3>{t("mojimori.admin.sectionWord")}</h3>
              <div className="moji-admin-form__grid">
                <Field label={t("mojimori.admin.characters")} wide>
                  <input
                    className="moji-user-field moji-admin-form__characters"
                    lang="ja"
                    value={charactersDraft}
                    required
                    onChange={(event) => setCharactersDraft(event.target.value)}
                  />
                </Field>
                <Field label={t("mojimori.admin.level")}>
                  <input
                    className="moji-user-field"
                    type="number"
                    min={1}
                    max={60}
                    required
                    value={form.level}
                    onChange={(event) => {
                      setLevelAuto(false);
                      patch({ level: Number(event.target.value) });
                    }}
                  />
                </Field>
                <Field label={t("mojimori.admin.lessonPosition")}>
                  <input
                    className="moji-user-field"
                    type="number"
                    min={0}
                    value={form.lessonPosition}
                    onChange={(event) => {
                      setPositionTouched(true);
                      patch({ lessonPosition: Number(event.target.value) });
                    }}
                  />
                </Field>
              </div>
              <KanjiCheck
                loading={!checkCurrent && charactersDraft.trim().length > 0}
                kanji={kanji}
                missing={missing}
                duplicateId={duplicateId}
                updatesExisting={updatesExisting}
                noKanji={!!noKanji}
              />
              {levelAuto && updatesExisting ? (
                <p className="moji-admin-form__muted">{t("mojimori.admin.levelKept")}</p>
              ) : levelAuto && autoLevel != null ? (
                <p className="moji-admin-form__muted">{t("mojimori.admin.levelAuto", { n: autoLevel })}</p>
              ) : null}
            </section>

            <section className="moji-admin-form__section">
              <h3>{t("mojimori.admin.sectionMeaning")}</h3>
              <MeaningRows rows={form.meanings} onChange={(meanings) => patch({ meanings })} />
              <Field label={t("mojimori.admin.partsOfSpeech")}>
                <input
                  className="moji-user-field"
                  value={posText}
                  placeholder={t("mojimori.admin.partsOfSpeechPlaceholder")}
                  onChange={(event) => setPosText(event.target.value)}
                />
              </Field>
              <AuxRows rows={form.auxiliaryMeanings} onChange={(auxiliaryMeanings) => patch({ auxiliaryMeanings })} />
              <Field label={t("mojimori.admin.meaningMnemonic")}>
                <textarea
                  className="moji-user-field moji-admin-form__text"
                  rows={3}
                  value={form.meaningMnemonic}
                  onChange={(event) => patch({ meaningMnemonic: event.target.value })}
                />
              </Field>
              <Field label={t("mojimori.admin.meaningHint")}>
                <textarea
                  className="moji-user-field moji-admin-form__text"
                  rows={2}
                  value={form.meaningHint}
                  onChange={(event) => patch({ meaningHint: event.target.value })}
                />
              </Field>
              <p className="mm-custom-modal__note">{t("mojimori.admin.markupHelp")}</p>
            </section>

            <section className="moji-admin-form__section">
              <h3>{t("mojimori.admin.sectionReading")}</h3>
              <ReadingRows rows={form.readings} onChange={(readings) => patch({ readings })} />
              <Field label={t("mojimori.admin.readingMnemonic")}>
                <textarea
                  className="moji-user-field moji-admin-form__text"
                  rows={3}
                  value={form.readingMnemonic}
                  onChange={(event) => patch({ readingMnemonic: event.target.value })}
                />
              </Field>
              <Field label={t("mojimori.admin.readingHint")}>
                <textarea
                  className="moji-user-field moji-admin-form__text"
                  rows={2}
                  value={form.readingHint}
                  onChange={(event) => patch({ readingHint: event.target.value })}
                />
              </Field>
              {id != null ? (
                <p className="mm-custom-modal__note">
                  {t("mojimori.admin.audioNote", { count: detail.data?.pronunciationAudios.length ?? 0 })}
                </p>
              ) : null}
            </section>

            <section className="moji-admin-form__section">
              <h3>{t("mojimori.admin.sectionContext")}</h3>
              <SentenceRows
                rows={form.contextSentences}
                onChange={(contextSentences) => patch({ contextSentences })}
              />
            </section>

            {error ? <p className="moji-admin__error">{error}</p> : null}

            <div className="moji-admin-form__footer">
              <button type="button" className="moji-btn" onClick={onClose}>
                {t("common.cancel")}
              </button>
              <button type="submit" className="moji-btn-primary" disabled={blocked || save.isPending}>
                {save.isPending
                  ? t("mojimori.admin.saving")
                  : id != null
                    ? t("mojimori.admin.save")
                    : updatesExisting
                      ? t("mojimori.admin.updateWord")
                      : t("mojimori.admin.create")}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>,
    host,
  );
}

function kanaOf(value: string): string {
  const trimmed = value.trim();
  return trimmed && isRomaji(trimmed) ? toKana(trimmed) : trimmed;
}

function Field({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return (
    <label className={`moji-admin-form__field${wide ? " is-wide" : ""}`}>
      <span>{label}</span>
      {children}
    </label>
  );
}

function KanjiCheck({
  loading,
  kanji,
  missing,
  duplicateId,
  updatesExisting,
  noKanji,
}: {
  loading: boolean;
  kanji: { id: number; characters: string | null; level: number }[];
  missing: string[];
  duplicateId: number | null;
  updatesExisting: boolean;
  noKanji: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="moji-admin-form__kanji" aria-live="polite">
      <span className="moji-admin-form__label">{t("mojimori.admin.composition")}</span>
      {loading ? (
        <span className="moji-admin-form__muted">{t("mojimori.admin.checking")}</span>
      ) : (
        <div className="moji-admin-form__chips">
          {kanji.map((item) => (
            <span key={item.id} className="moji-admin-chip" lang="ja" title={t("mojimori.admin.levelN", { n: item.level })}>
              {item.characters}
              <small>{item.level}</small>
            </span>
          ))}
          {missing.map((char) => (
            <span key={char} className="moji-admin-chip is-missing" lang="ja">
              {char}
            </span>
          ))}
        </div>
      )}
      {missing.length ? (
        <p className="moji-admin__error">{t("mojimori.admin.missingKanji", { kanji: missing.join(" ") })}</p>
      ) : null}
      {noKanji ? <p className="moji-admin__error">{t("mojimori.admin.needsKanji")}</p> : null}
      {duplicateId != null && updatesExisting ? (
        <p className="moji-admin-form__notice">{t("mojimori.admin.existsNotice", { id: duplicateId })}</p>
      ) : duplicateId != null ? (
        <p className="moji-admin__error">{t("mojimori.admin.duplicate", { id: duplicateId })}</p>
      ) : null}
    </div>
  );
}

function RowTools({
  primary,
  accepted,
  onPrimary,
  onAccepted,
  onRemove,
  canRemove,
  name,
}: {
  primary: boolean;
  accepted: boolean;
  onPrimary: () => void;
  onAccepted: (value: boolean) => void;
  onRemove: () => void;
  canRemove: boolean;
  name: string;
}) {
  const { t } = useTranslation();
  return (
    <div className="moji-admin-form__tools">
      <label>
        <input type="radio" name={name} checked={primary} onChange={onPrimary} />
        {t("mojimori.admin.primary")}
      </label>
      <label>
        <input type="checkbox" checked={accepted} onChange={(event) => onAccepted(event.target.checked)} />
        {t("mojimori.admin.accepted")}
      </label>
      <button
        type="button"
        className="moji-admin__icon moji-admin__icon--danger"
        aria-label={t("mojimori.admin.removeRow")}
        disabled={!canRemove}
        onClick={onRemove}
      >
        <Trash2 size={14} />
      </button>
    </div>
  );
}

function AddRow({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="moji-admin-form__add" onClick={onClick}>
      <Plus size={14} />
      {label}
    </button>
  );
}

function MeaningRows({ rows, onChange }: { rows: AdminVocabMeaning[]; onChange: (rows: AdminVocabMeaning[]) => void }) {
  const { t } = useTranslation();
  return (
    <div className="moji-admin-form__rows">
      <span className="moji-admin-form__label">{t("mojimori.admin.meanings")}</span>
      {rows.map((row, index) => (
        <div key={index} className="moji-admin-form__row">
          <input
            className="moji-user-field"
            value={row.meaning}
            required={index === 0}
            placeholder={row.primary ? t("mojimori.admin.primaryMeaning") : t("mojimori.admin.alternative")}
            onChange={(event) => onChange(replaceAt(rows, index, { ...row, meaning: event.target.value }))}
          />
          <RowTools
            name="meaning-primary"
            primary={row.primary}
            accepted={row.acceptedAnswer}
            onPrimary={() => onChange(makePrimary(rows, index))}
            onAccepted={(acceptedAnswer) => onChange(replaceAt(rows, index, { ...row, acceptedAnswer }))}
            onRemove={() => onChange(removeKeepingPrimary(rows, index))}
            canRemove={rows.length > 1}
          />
        </div>
      ))}
      <AddRow
        label={t("mojimori.admin.addMeaning")}
        onClick={() => onChange([...rows, { meaning: "", primary: false, acceptedAnswer: true }])}
      />
    </div>
  );
}

function ReadingRows({ rows, onChange }: { rows: AdminVocabReading[]; onChange: (rows: AdminVocabReading[]) => void }) {
  const { t } = useTranslation();
  return (
    <div className="moji-admin-form__rows">
      <span className="moji-admin-form__label">{t("mojimori.admin.readings")}</span>
      {rows.map((row, index) => (
        <div key={index} className="moji-admin-form__row">
          <input
            className="moji-user-field"
            lang="ja"
            value={row.reading}
            required={index === 0}
            placeholder={t("mojimori.admin.readingPlaceholder")}
            onChange={(event) => onChange(replaceAt(rows, index, { ...row, reading: event.target.value }))}
            onBlur={(event) => {
              const kana = kanaOf(event.target.value);
              if (kana !== row.reading) onChange(replaceAt(rows, index, { ...row, reading: kana }));
            }}
          />
          <RowTools
            name="reading-primary"
            primary={row.primary}
            accepted={row.acceptedAnswer}
            onPrimary={() => onChange(makePrimary(rows, index))}
            onAccepted={(acceptedAnswer) => onChange(replaceAt(rows, index, { ...row, acceptedAnswer }))}
            onRemove={() => onChange(removeKeepingPrimary(rows, index))}
            canRemove={rows.length > 1}
          />
        </div>
      ))}
      <AddRow
        label={t("mojimori.admin.addReading")}
        onClick={() => onChange([...rows, { reading: "", primary: false, acceptedAnswer: true }])}
      />
    </div>
  );
}

function AuxRows({ rows, onChange }: { rows: AdminVocabAuxMeaning[]; onChange: (rows: AdminVocabAuxMeaning[]) => void }) {
  const { t } = useTranslation();
  return (
    <div className="moji-admin-form__rows">
      <span className="moji-admin-form__label">{t("mojimori.admin.auxMeanings")}</span>
      <p className="moji-admin-form__muted">{t("mojimori.admin.auxHelp")}</p>
      {rows.map((row, index) => (
        <div key={index} className="moji-admin-form__row">
          <input
            className="moji-user-field"
            value={row.meaning}
            onChange={(event) => onChange(replaceAt(rows, index, { ...row, meaning: event.target.value }))}
          />
          <div className="moji-admin-form__tools">
            <select
              className="moji-user-field moji-admin-form__select"
              value={row.type}
              onChange={(event) => onChange(replaceAt(rows, index, { ...row, type: event.target.value }))}
            >
              <option value="whitelist">{t("mojimori.admin.whitelist")}</option>
              <option value="blacklist">{t("mojimori.admin.blacklist")}</option>
            </select>
            <button
              type="button"
              className="moji-admin__icon moji-admin__icon--danger"
              aria-label={t("mojimori.admin.removeRow")}
              onClick={() => onChange(removeAt(rows, index))}
            >
              <Trash2 size={14} />
            </button>
          </div>
        </div>
      ))}
      <AddRow
        label={t("mojimori.admin.addAux")}
        onClick={() => onChange([...rows, { meaning: "", type: "whitelist" }])}
      />
    </div>
  );
}

function SentenceRows({ rows, onChange }: { rows: AdminVocabSentence[]; onChange: (rows: AdminVocabSentence[]) => void }) {
  const { t } = useTranslation();
  return (
    <div className="moji-admin-form__rows">
      {rows.map((row, index) => (
        <div key={index} className="moji-admin-form__sentence">
          <input
            className="moji-user-field"
            lang="ja"
            value={row.ja}
            required
            placeholder={t("mojimori.admin.sentenceJa")}
            onChange={(event) => onChange(replaceAt(rows, index, { ...row, ja: event.target.value }))}
          />
          <input
            className="moji-user-field"
            value={row.en}
            required
            placeholder={t("mojimori.admin.sentenceEn")}
            onChange={(event) => onChange(replaceAt(rows, index, { ...row, en: event.target.value }))}
          />
          <button
            type="button"
            className="moji-admin__icon moji-admin__icon--danger"
            aria-label={t("mojimori.admin.removeRow")}
            onClick={() => onChange(removeAt(rows, index))}
          >
            <Trash2 size={14} />
          </button>
        </div>
      ))}
      <AddRow label={t("mojimori.admin.addSentence")} onClick={() => onChange([...rows, { ja: "", en: "" }])} />
    </div>
  );
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Older browsers: copy through a hidden text box.
    const box = document.createElement("textarea");
    box.value = text;
    box.setAttribute("readonly", "");
    box.style.position = "fixed";
    box.style.opacity = "0";
    document.body.appendChild(box);
    box.select();
    box.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    box.remove();
    return ok;
  }
}

/** Copy a prompt for an AI agent, then paste its reply to fill the form. */
function AiImport({
  prompt,
  note,
  onImport,
}: {
  prompt: string;
  note: { ok: boolean; text: string } | null;
  onImport: (raw: string) => boolean;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState<"idle" | "done" | "failed">("idle");
  const [showPrompt, setShowPrompt] = useState(false);
  const [draft, setDraft] = useState("");

  useEffect(() => {
    if (copied === "idle") return;
    const timer = window.setTimeout(() => setCopied("idle"), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  return (
    <section className="moji-admin-form__section moji-admin-ai">
      <h3>
        <Sparkles size={16} aria-hidden="true" />
        {t("mojimori.admin.import.title")}
      </h3>
      <ol className="moji-admin-ai__steps">
        <li>{t("mojimori.admin.import.step1")}</li>
        <li>{t("mojimori.admin.import.step2")}</li>
        <li>{t("mojimori.admin.import.step3")}</li>
      </ol>
      <div className="moji-admin-ai__actions">
        <button
          type="button"
          className="moji-btn"
          onClick={async () => {
            const ok = await copyText(prompt);
            setCopied(ok ? "done" : "failed");
            if (!ok) setShowPrompt(true);
          }}
        >
          {copied === "done" ? <Check size={15} /> : <ClipboardCopy size={15} />}
          {copied === "done" ? t("mojimori.admin.import.copied") : t("mojimori.admin.import.copy")}
        </button>
        <button type="button" className="moji-admin-form__add" onClick={() => setShowPrompt((open) => !open)}>
          {showPrompt ? t("mojimori.admin.import.hidePrompt") : t("mojimori.admin.import.showPrompt")}
        </button>
      </div>
      {copied === "failed" ? <p className="moji-admin__error">{t("mojimori.admin.import.copyFailed")}</p> : null}
      {showPrompt ? (
        <textarea
          className="moji-user-field moji-admin-ai__prompt"
          readOnly
          rows={8}
          value={prompt}
          onFocus={(event) => event.currentTarget.select()}
        />
      ) : null}
      <textarea
        className="moji-user-field moji-admin-ai__paste"
        rows={3}
        value={draft}
        placeholder={t("mojimori.admin.import.pastePlaceholder")}
        onChange={(event) => setDraft(event.target.value)}
        onPaste={(event) => {
          const pasted = event.clipboardData.getData("text");
          if (pasted && onImport(pasted)) {
            event.preventDefault();
            setDraft("");
          }
        }}
      />
      <div className="moji-admin-ai__actions">
        <button
          type="button"
          className="moji-btn"
          disabled={!draft.trim()}
          onClick={() => {
            if (onImport(draft)) setDraft("");
          }}
        >
          {t("mojimori.admin.import.fill")}
        </button>
        {note ? (
          <span className={note.ok ? "moji-admin-form__notice" : "moji-admin__error"} role="status">
            {note.text}
          </span>
        ) : null}
      </div>
    </section>
  );
}

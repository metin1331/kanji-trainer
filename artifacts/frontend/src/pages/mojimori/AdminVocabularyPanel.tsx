import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, Pencil, Plus, Search, Trash2 } from "lucide-react";
import { useConfirm } from "../../components/ConfirmProvider";
import { useTranslation } from "../../i18n/I18nProvider";
import {
  useAdminVocabulary,
  useDeleteAdminVocabulary,
  type AdminVocabRow,
} from "../../hooks/useMojiMoriAdmin";
import { FieldSelect } from "./MojiFieldSelect";
import { AdminVocabularyForm } from "./AdminVocabularyForm";

const PAGE_SIZE = 25;
const LEVELS = Array.from({ length: 60 }, (_, i) => i + 1);

type Editing = { id: number | null } | null;

/** Admin-only table of vocabulary cards with create, edit and delete. */
export function AdminVocabularyPanel() {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [level, setLevel] = useState<number | null>(null);
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<Editing>(null);
  const [error, setError] = useState<string | null>(null);
  const list = useAdminVocabulary({ q: search, level, page, pageSize: PAGE_SIZE });
  const remove = useDeleteAdminVocabulary();

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearch(query.trim());
      setPage(1);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [query]);

  const data = list.data;
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const first = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const last = Math.min(total, page * PAGE_SIZE);

  useEffect(() => {
    if (page > pages) setPage(pages);
  }, [page, pages]);

  async function deleteRow(row: AdminVocabRow) {
    const ok = await confirm({
      title: t("mojimori.admin.deleteTitle"),
      message: t("mojimori.admin.deleteMessage", {
        word: row.characters ?? `#${row.id}`,
        meaning: row.primaryMeaning,
      }),
      confirmLabel: t("common.delete"),
    });
    if (!ok) return;
    setError(null);
    try {
      await remove.mutateAsync(row.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("mojimori.admin.deleteFailed"));
    }
  }

  return (
    <section className="glass-panel moji-settings__panel moji-admin">
      <div className="moji-admin__head">
        <div>
          <h2>{t("mojimori.admin.title")}</h2>
          <p className="moji-settings__lead">{t("mojimori.admin.help")}</p>
        </div>
        <button type="button" className="moji-btn" onClick={() => setEditing({ id: null })}>
          <Plus size={15} />
          {t("mojimori.admin.add")}
        </button>
      </div>

      <div className="moji-admin__filters">
        <label className="moji-admin__search">
          <Search size={15} aria-hidden="true" />
          <input
            className="moji-user-field"
            type="search"
            value={query}
            placeholder={t("mojimori.admin.searchPlaceholder")}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <div className="moji-admin__level">
          <FieldSelect
            value={level ? String(level) : ""}
            onChange={(value) => {
              setLevel(value ? Number(value) : null);
              setPage(1);
            }}
            options={[
              { value: "", label: t("mojimori.admin.allLevels") },
              ...LEVELS.map((n) => ({ value: String(n), label: t("mojimori.admin.levelN", { n }) })),
            ]}
          />
        </div>
      </div>

      {error ? <p className="moji-admin__error">{error}</p> : null}

      <div className="moji-admin__table-wrap">
        <table className="moji-admin__table">
          <thead>
            <tr>
              <th>{t("mojimori.admin.colId")}</th>
              <th>{t("mojimori.admin.colWord")}</th>
              <th>{t("mojimori.admin.colReading")}</th>
              <th>{t("mojimori.admin.colMeaning")}</th>
              <th>{t("mojimori.admin.colType")}</th>
              <th>{t("mojimori.admin.colLevel")}</th>
              <th aria-label={t("mojimori.admin.colActions")} />
            </tr>
          </thead>
          <tbody>
            {data?.items.map((row) => (
              <tr key={row.id} onClick={() => setEditing({ id: row.id })}>
                <td className="moji-admin__id">{row.id}</td>
                <td className="moji-admin__word" lang="ja">
                  {row.characters}
                </td>
                <td className="moji-admin__reading" lang="ja">
                  {row.primaryReading}
                </td>
                <td>
                  <span className="moji-admin__meaning">{row.primaryMeaning}</span>
                  {row.otherMeanings.length ? (
                    <span className="moji-admin__more">{row.otherMeanings.join(", ")}</span>
                  ) : null}
                </td>
                <td>
                  <span className="moji-admin__pos">{row.partsOfSpeech.join(", ")}</span>
                </td>
                <td>{row.level}</td>
                <td className="moji-admin__actions">
                  <button
                    type="button"
                    className="moji-admin__icon"
                    aria-label={t("mojimori.admin.edit")}
                    onClick={(event) => {
                      event.stopPropagation();
                      setEditing({ id: row.id });
                    }}
                  >
                    <Pencil size={15} />
                  </button>
                  <button
                    type="button"
                    className="moji-admin__icon moji-admin__icon--danger"
                    aria-label={t("common.delete")}
                    disabled={remove.isPending && remove.variables === row.id}
                    onClick={(event) => {
                      event.stopPropagation();
                      void deleteRow(row);
                    }}
                  >
                    <Trash2 size={15} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {list.isLoading ? (
          <p className="moji-admin__empty">{t("mojimori.admin.loading")}</p>
        ) : list.isError ? (
          <p className="moji-admin__empty moji-admin__error">{list.error.message}</p>
        ) : data && data.items.length === 0 ? (
          <p className="moji-admin__empty">{t("mojimori.admin.empty")}</p>
        ) : null}
      </div>

      <div className="moji-admin__pager">
        <span>{t("mojimori.admin.range", { first, last, total })}</span>
        <div>
          <button
            type="button"
            className="moji-admin__icon"
            aria-label={t("mojimori.admin.prev")}
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
          >
            <ChevronLeft size={16} />
          </button>
          <span>
            {page} / {pages}
          </span>
          <button
            type="button"
            className="moji-admin__icon"
            aria-label={t("mojimori.admin.next")}
            disabled={page >= pages}
            onClick={() => setPage((p) => Math.min(pages, p + 1))}
          >
            <ChevronRight size={16} />
          </button>
        </div>
      </div>

      {editing ? (
        <AdminVocabularyForm id={editing.id} onClose={() => setEditing(null)} />
      ) : null}
    </section>
  );
}

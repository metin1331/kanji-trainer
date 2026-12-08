import { useEffect, useMemo, useState, type FormEvent } from "react";
import { ArrowUp, Check, RotateCcw, Search } from "lucide-react";
import * as wanakana from "wanakana";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { useAuth } from "../../auth/AuthProvider";
import { useTranslation } from "../../i18n/I18nProvider";
import {
  useChangeMojiMoriStages,
  useMojiMoriReviewList,
  useRestoreMojiMoriStages,
  type MojiMoriStageSnapshot,
} from "../../hooks/useMojiMori";
import {
  SRS_COMPLETED_STAGE,
  SRS_STAGES,
  mojiMoriSubjectHref,
  type MojiMoriSubjectSummary,
} from "../../lib/mojiMori";
import { Slider } from "@/components/ui/slider";
import { FieldSelect, MultiFieldSelect } from "./MojiFieldSelect";
import { MojiMoriLayout } from "./MojiMoriLayout";
import { MojiMoriLoading } from "./MojiMoriLoading";
import { LevelSubjectCard } from "./SubjectTile";

type SortKey = "stage-asc" | "stage-desc" | "level" | "type";

const TYPE_ORDER: Record<string, number> = { radical: 0, kanji: 1, vocabulary: 2 };
const TYPES = ["radical", "kanji", "vocabulary"] as const;
const FULL_RANGE: [number, number] = [0, 100];
const RANGE_PRESETS: [number, number][] = [
  [0, 50],
  [0, 90],
  [70, 100],
];
const UNDO_KEY = "mojimori.reviewList.undo";
const MAX_UNDO = 20;

function stageOf(subject: MojiMoriSubjectSummary) {
  return subject.progress?.srsStage ?? 0;
}

function readUndo(): MojiMoriStageSnapshot[][] {
  try {
    const raw = sessionStorage.getItem(UNDO_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const SORT_KEYS: SortKey[] = ["stage-asc", "stage-desc", "level", "type"];
const LIMITS = ["25", "50", "100", "200", "all"] as const;
type Limit = (typeof LIMITS)[number];
const DEFAULT_LIMIT: Limit = "25";

type UrlFilters = {
  q: string;
  sort: SortKey;
  stages: string[];
  types: string[];
  range: [number, number];
  show: Limit;
};

/** Filters from ?q=&sort=&stages=5,2&types=kanji&correct=70-100 */
function readUrlFilters(search: string): UrlFilters {
  const params = new URLSearchParams(search);
  const list = (key: string) =>
    (params.get(key) ?? "").split(",").map((part) => part.trim()).filter(Boolean);
  const sort = params.get("sort") as SortKey | null;
  const [low, high] = (params.get("correct") ?? "").split("-").map(Number);
  const range: [number, number] =
    Number.isInteger(low) && Number.isInteger(high) && 0 <= low && low < high && high <= 100
      ? [low, high]
      : FULL_RANGE;
  return {
    q: params.get("q") ?? "",
    sort: sort && SORT_KEYS.includes(sort) ? sort : "stage-asc",
    stages: list("stages").filter((stage) => SRS_STAGES.some((item) => String(item.stage) === stage)),
    types: list("types").filter((type) => (TYPES as readonly string[]).includes(type)),
    range,
    show: (LIMITS as readonly string[]).includes(params.get("show") ?? "")
      ? (params.get("show") as Limit)
      : DEFAULT_LIMIT,
  };
}

function writeUrlFilters(filters: UrlFilters) {
  const params = new URLSearchParams();
  if (filters.q.trim()) params.set("q", filters.q.trim());
  if (filters.sort !== "stage-asc") params.set("sort", filters.sort);
  if (filters.stages.length) params.set("stages", filters.stages.join(","));
  if (filters.types.length) params.set("types", filters.types.join(","));
  if (filters.range[0] !== FULL_RANGE[0] || filters.range[1] !== FULL_RANGE[1]) {
    params.set("correct", `${filters.range[0]}-${filters.range[1]}`);
  }
  if (filters.show !== DEFAULT_LIMIT) params.set("show", filters.show);
  const qs = params.toString().replace(/%2C/gi, ",");
  const next = `${window.location.pathname}${qs ? `?${qs}` : ""}`;
  if (next !== `${window.location.pathname}${window.location.search}`) {
    window.history.replaceState(window.history.state, "", next);
  }
}

/** Same rule as the review queue: stage 1–12 and next review time reached. */
function isDue(subject: MojiMoriSubjectSummary, now: number) {
  const stage = subject.progress?.srsStage ?? 0;
  if (stage < 1 || stage >= SRS_COMPLETED_STAGE) return false;
  const at = subject.progress?.availableAt;
  return !at || new Date(at).getTime() <= now;
}

function matches(subject: MojiMoriSubjectSummary, query: string) {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const kana = wanakana.isRomaji(needle) ? wanakana.toHiragana(needle) : needle;
  const katakana = wanakana.toKatakana(kana);
  return [
    subject.characters ?? "",
    subject.primaryMeaning.toLowerCase(),
    subject.slug.toLowerCase(),
    subject.primaryReading,
  ].some(
    (field) =>
      field.includes(needle) ||
      (kana !== needle && (field.includes(kana) || field.includes(katakana))),
  );
}

export function MojiMoriReviewListPage() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";
  const listQuery = useMojiMoriReviewList();
  const changeStages = useChangeMojiMoriStages();
  const restoreStages = useRestoreMojiMoriStages();

  // Loaded once; stage changes update it locally (see merge) instead of refetching.
  const [items, setItems] = useState<MojiMoriSubjectSummary[] | null>(null);
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [undo, setUndo] = useState<MojiMoriStageSnapshot[][]>(readUndo);
  const [initial] = useState(() => readUrlFilters(window.location.search));
  const [draft, setDraft] = useState(initial.q);
  const [query, setQuery] = useState(initial.q);
  const [sort, setSort] = useState<SortKey>(initial.sort);
  const [stageFilter, setStageFilter] = useState<string[]>(initial.stages);
  const [typeFilter, setTypeFilter] = useState<string[]>(initial.types);
  const [range, setRange] = useState<[number, number]>(initial.range);
  const [show, setShow] = useState<Limit>(initial.show);
  const [answers, setAnswers] = useState<Record<string, [number, number]>>({});
  const rangeActive = range[0] !== FULL_RANGE[0] || range[1] !== FULL_RANGE[1];
  const busy = changeStages.isPending || restoreStages.isPending;
  const error = changeStages.error ?? restoreStages.error;

  useEffect(() => {
    if (items == null && listQuery.data) {
      setItems(listQuery.data.subjects);
      setAnswers(listQuery.data.answers ?? {});
    }
  }, [items, listQuery.data]);

  useEffect(() => {
    writeUrlFilters({ q: query, sort, stages: stageFilter, types: typeFilter, range, show });
  }, [query, sort, stageFilter, typeFilter, range, show]);

  useEffect(() => {
    sessionStorage.setItem(UNDO_KEY, JSON.stringify(undo));
  }, [undo]);

  /**
   * Apply updated cards: ones no longer due (staged up, next review in the future)
   * leave the list; restored ones that are due again come back.
   */
  function merge(updated: MojiMoriSubjectSummary[]) {
    const now = Date.now();
    const byId = new Map(updated.map((subject) => [subject.id, subject]));
    const gone = new Set(
      updated.filter((subject) => !isDue(subject, now)).map((subject) => subject.id),
    );
    setItems((current) => {
      const list = current ?? [];
      const known = new Set(list.map((subject) => subject.id));
      return [
        ...list.map((subject) => byId.get(subject.id) ?? subject),
        ...updated.filter((subject) => !known.has(subject.id)),
      ].filter((subject) => !gone.has(subject.id));
    });
    if (gone.size > 0) {
      setSelected((current) => new Set([...current].filter((id) => !gone.has(id))));
    }
  }

  /** Combined Answered Correct in %, or null before the first answer. */
  function accuracyOf(subject: MojiMoriSubjectSummary): number | null {
    const [correct, total] = answers[subject.id] ?? [0, 0];
    return total > 0 ? Math.round((correct / total) * 100) : null;
  }

  const visible = useMemo(() => {
    const list = (items ?? []).filter((subject) => {
      if (!matches(subject, query)) return false;
      if (stageFilter.length && !stageFilter.includes(String(stageOf(subject)))) return false;
      if (typeFilter.length && !typeFilter.includes(subject.objectType)) return false;
      if (rangeActive) {
        const percent = accuracyOf(subject);
        if (percent == null || percent < range[0] || percent > range[1]) return false;
      }
      return true;
    });
    return list.sort((a, b) => {
      const byStage = stageOf(a) - stageOf(b);
      const byType = (TYPE_ORDER[a.objectType] ?? 9) - (TYPE_ORDER[b.objectType] ?? 9);
      const byLevel = a.level - b.level;
      if (sort === "stage-asc") return byStage || byType || byLevel || a.id - b.id;
      if (sort === "stage-desc") return -byStage || byType || byLevel || a.id - b.id;
      if (sort === "level") return byLevel || byType || byStage || a.id - b.id;
      return byType || byLevel || byStage || a.id - b.id;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, query, stageFilter, typeFilter, range, answers, sort]);

  const stageCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const subject of items ?? []) {
      counts.set(stageOf(subject), (counts.get(stageOf(subject)) ?? 0) + 1);
    }
    return counts;
  }, [items]);

  function stageLabel(stage: number) {
    const entry = SRS_STAGES.find((item) => item.stage === stage);
    return entry ? t(`mojimori.stages.${entry.key}`) : t("mojimori.locked");
  }

  function toggle(subject: MojiMoriSubjectSummary) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(subject.id)) next.delete(subject.id);
      else next.add(subject.id);
      return next;
    });
  }

  async function apply(ids: number[], srsStage?: number) {
    if (ids.length === 0) return;
    const result = await changeStages.mutateAsync({ ids, srsStage });
    merge(result.subjects);
    if (result.snapshots.length > 0) {
      setUndo((stack) => [...stack, result.snapshots].slice(-MAX_UNDO));
    }
  }

  async function restore() {
    const last = undo[undo.length - 1];
    if (!last) return;
    const result = await restoreStages.mutateAsync(last);
    setUndo((stack) => stack.slice(0, -1));
    merge(result.subjects);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    setQuery(draft);
  }

  // Only cards on screen count, so a filter or search never stages up hidden ones.
  // Only the first `show` matches are rendered (and can be selected).
  const shown = show === "all" ? visible : visible.slice(0, Number(show));
  const selectedIds = shown.filter((subject) => selected.has(subject.id)).map((subject) => subject.id);
  const allVisibleSelected =
    shown.length > 0 && shown.every((subject) => selected.has(subject.id));

  return (
    <MojiMoriLayout>
      <h1 className="mb-4 text-2xl font-bold">{t("mojimori.reviewList.title")}</h1>
      <form onSubmit={submit} className="mb-4 flex gap-2">
        <div className="relative flex-1">
          <Search
            size={16}
            className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-[#888]"
          />
          <input
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              if (!event.target.value) setQuery("");
            }}
            placeholder={t("mojimori.searchPlaceholder")}
            className="moji-field"
          />
        </div>
        <button type="submit" className="moji-btn-primary">
          {t("mojimori.searchButton")}
        </button>
      </form>

      <div className="moji-review-list__toolbar mb-5">
        <div className="moji-setting__control">
          <FieldSelect
            value={sort}
            onChange={(value) => setSort(value as SortKey)}
            options={[
              { value: "stage-asc", label: t("mojimori.reviewList.sortStageAsc") },
              { value: "stage-desc", label: t("mojimori.reviewList.sortStageDesc") },
              { value: "level", label: t("mojimori.reviewList.sortLevel") },
              { value: "type", label: t("mojimori.reviewList.sortType") },
            ]}
          />
        </div>
        <div className="moji-setting__control">
          <MultiFieldSelect
            values={stageFilter}
            onChange={setStageFilter}
            emptyLabel={t("mojimori.reviewList.allStages")}
            manyLabel={(count) => t("mojimori.reviewList.stagesPicked", { count })}
            options={SRS_STAGES.filter(({ stage }) => stageCounts.has(stage)).map(({ stage }) => ({
              value: String(stage),
              label: `${stageLabel(stage)} (${stageCounts.get(stage)})`,
            }))}
          />
        </div>
        <div className="moji-setting__control">
          <MultiFieldSelect
            values={typeFilter}
            onChange={setTypeFilter}
            emptyLabel={t("mojimori.reviewList.allTypes")}
            manyLabel={(count) => t("mojimori.reviewList.typesPicked", { count })}
            options={TYPES.map((type) => ({ value: type, label: t(`mojimori.types.${type}`) }))}
          />
        </div>
        <div className="moji-setting__control moji-review-list__show">
          <FieldSelect
            value={show}
            onChange={(value) => setShow(value as Limit)}
            options={LIMITS.map((limit) => ({
              value: limit,
              label:
                limit === "all"
                  ? t("mojimori.reviewList.showAll")
                  : t("mojimori.reviewList.showCount", { count: limit }),
            }))}
          />
        </div>
        {isAdmin ? (
          <>
            <button
              type="button"
              className="moji-btn-primary"
              disabled={busy || selectedIds.length === 0}
              onClick={() => void apply(selectedIds)}
            >
              <ArrowUp size={16} aria-hidden />
              {t("mojimori.reviewList.stageUp", { count: selectedIds.length })}
            </button>
            <button
              type="button"
              className="moji-btn"
              disabled={busy || undo.length === 0}
              onClick={() => void restore()}
              title={t("mojimori.reviewList.restoreHelp")}
            >
              <RotateCcw size={16} aria-hidden />
              {t("mojimori.reviewList.restore")}
            </button>
          </>
        ) : null}
        <button
          type="button"
          className="moji-btn"
          disabled={shown.length === 0}
          onClick={() =>
            setSelected((current) => {
              const next = new Set(current);
              for (const subject of shown) {
                if (allVisibleSelected) next.delete(subject.id);
                else next.add(subject.id);
              }
              return next;
            })
          }
        >
          {allVisibleSelected
            ? t("mojimori.reviewList.clearSelection")
            : t("mojimori.reviewList.selectAll")}
        </button>
      </div>

      <div className="moji-review-list__range mb-5">
        <div className="moji-review-list__range-head">
          <span className="text-sm font-medium">{t("mojimori.combinedCorrect")}</span>
          <span className="moji-review-list__range-value">
            {range[0]}% – {range[1]}%
          </span>
        </div>
        <Slider
          className="moji-review-list__slider"
          min={0}
          max={100}
          step={1}
          minStepsBetweenThumbs={1}
          value={range}
          onValueChange={(value) => setRange([value[0] ?? 0, value[1] ?? 100])}
          aria-label={t("mojimori.combinedCorrect")}
        />
        <div className="moji-review-list__presets">
          {RANGE_PRESETS.map(([low, high]) => (
            <button
              key={`${low}-${high}`}
              type="button"
              className={`moji-btn${range[0] === low && range[1] === high ? " is-on" : ""}`}
              onClick={() => setRange([low, high])}
            >
              {low}–{high}%
            </button>
          ))}
          <button
            type="button"
            className="moji-btn"
            disabled={!rangeActive}
            onClick={() => setRange(FULL_RANGE)}
          >
            {t("mojimori.reviewList.rangeAll")}
          </button>
        </div>
        {rangeActive ? (
          <p className="mt-1 text-xs text-[var(--color-muted)]">{t("mojimori.reviewList.rangeHelp")}</p>
        ) : null}
      </div>

      {error ? <p className="mb-3 text-sm text-[#b4233a]">{error.message}</p> : null}

      {items == null ? (
        listQuery.isError ? (
          <p className="text-sm text-[#b4233a]">{listQuery.error.message}</p>
        ) : (
          <MojiMoriLoading />
        )
      ) : (
        <>
          <p className="mb-3 text-sm text-[#666]">
            {query.trim()
              ? t("mojimori.searchCount", { count: visible.length, query })
              : t("mojimori.reviewList.count", { count: visible.length })}
            {shown.length < visible.length
              ? ` · ${t("mojimori.reviewList.showing", { count: shown.length })}`
              : ""}
            {selectedIds.length > 0
              ? ` · ${t("mojimori.reviewList.selected", { count: selectedIds.length })}`
              : ""}
          </p>
          {visible.length ? (
            <div className="flex flex-wrap gap-2">
              {shown.map((subject) => {
                const stage = stageOf(subject);
                const card = (
                  <LevelSubjectCard
                    subject={subject}
                    caption
                    showBar={false}
                    onOpen={toggle}
                    className={`subject-tile moji-review-list__card${
                      selected.has(subject.id) ? " is-selected" : ""
                    }`}
                    above={
                      <span className="moji-tile__reading" lang="ja">
                        {stageLabel(stage)}
                      </span>
                    }
                  />
                );
                return (
                  <ContextMenu key={subject.id}>
                    <ContextMenuTrigger asChild>
                      <div className="flex">{card}</div>
                    </ContextMenuTrigger>
                    <ContextMenuContent className="moji-review-list__menu">
                      <ContextMenuItem
                        onSelect={() =>
                          window.open(mojiMoriSubjectHref(subject), "_blank", "noopener")
                        }
                      >
                        {t("mojimori.reviewList.open")}
                      </ContextMenuItem>
                      {isAdmin ? (
                        <>
                          <ContextMenuSeparator />
                          <ContextMenuLabel>{t("mojimori.stageMenu")}</ContextMenuLabel>
                          {SRS_STAGES.map((item) => (
                            <ContextMenuItem
                              key={item.stage}
                              disabled={busy}
                              className="gap-2"
                              onSelect={() => {
                                if (item.stage !== stage) void apply([subject.id], item.stage);
                              }}
                            >
                              <Check
                                size={14}
                                aria-hidden
                                className={item.stage === stage ? "" : "invisible"}
                              />
                              <span className={item.stage === stage ? "font-semibold" : ""}>
                                {t(`mojimori.stages.${item.key}`)}
                              </span>
                            </ContextMenuItem>
                          ))}
                        </>
                      ) : null}
                    </ContextMenuContent>
                  </ContextMenu>
                );
              })}
            </div>
          ) : (
            <p className="text-sm text-[#888]">{t("mojimori.empty")}</p>
          )}
        </>
      )}
    </MojiMoriLayout>
  );
}

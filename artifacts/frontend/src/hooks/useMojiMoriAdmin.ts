import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "../lib/apiOrigin";

export type AdminVocabRow = {
  id: number;
  characters: string | null;
  level: number;
  primaryMeaning: string;
  otherMeanings: string[];
  primaryReading: string;
  partsOfSpeech: string[];
  lessonPosition: number;
  updatedAt: string;
};

export type AdminVocabPage = {
  items: AdminVocabRow[];
  total: number;
  page: number;
  pageSize: number;
};

export type AdminVocabMeaning = { meaning: string; primary: boolean; acceptedAnswer: boolean };
export type AdminVocabAuxMeaning = { meaning: string; type: "whitelist" | "blacklist" | string };
export type AdminVocabReading = { reading: string; primary: boolean; acceptedAnswer: boolean };
export type AdminVocabSentence = { ja: string; en: string };

/** What the admin form sends; ids, links and audio are managed by the server. */
export type AdminVocabInput = {
  characters: string;
  slug: string;
  level: number;
  lessonPosition: number;
  meanings: AdminVocabMeaning[];
  auxiliaryMeanings: AdminVocabAuxMeaning[];
  readings: AdminVocabReading[];
  partsOfSpeech: string[];
  meaningMnemonic: string;
  meaningHint: string;
  readingMnemonic: string;
  readingHint: string;
  contextSentences: AdminVocabSentence[];
};

export type AdminKanjiRef = {
  id: number;
  characters: string | null;
  level: number;
  primaryMeaning?: string;
  primaryReading?: string;
  readings?: { reading: string; type?: string; primary: boolean }[];
};

export type AdminVocabDetail = AdminVocabInput & {
  id: number;
  pronunciationAudios: { url: string; contentType: string; metadata: Record<string, unknown> }[];
  components: AdminKanjiRef[];
  updatedAt: string;
};

export type AdminKanjiCheck = {
  kanji: AdminKanjiRef[];
  missing: string[];
  duplicateId: number | null;
};

export type AdminVocabListParams = {
  q: string;
  level: number | null;
  page: number;
  pageSize: number;
};

async function parseJson<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = typeof (data as { error?: string }).error === "string" ? (data as { error: string }).error : res.statusText;
    throw new Error(msg || "Request failed");
  }
  return data as T;
}

const BASE = "/api/mojimori/admin/vocabulary";

export function useAdminVocabulary(params: AdminVocabListParams) {
  return useQuery({
    queryKey: ["mojimori-admin", "vocabulary", params] as const,
    queryFn: async () => {
      const search = new URLSearchParams({ page: String(params.page), pageSize: String(params.pageSize) });
      if (params.q) search.set("q", params.q);
      if (params.level) search.set("level", String(params.level));
      return parseJson<AdminVocabPage>(await apiFetch(`${BASE}?${search}`));
    },
    placeholderData: keepPreviousData,
  });
}

export async function fetchAdminVocabulary(id: number): Promise<AdminVocabDetail> {
  return parseJson<AdminVocabDetail>(await apiFetch(`${BASE}/${id}`));
}

export function useAdminVocabularyDetail(id: number | null) {
  return useQuery({
    queryKey: ["mojimori-admin", "vocabulary-detail", id] as const,
    queryFn: () => fetchAdminVocabulary(id!),
    enabled: id != null,
    staleTime: 0,
  });
}

export function useAdminKanjiCheck(characters: string, exceptId: number | null) {
  const trimmed = characters.trim();
  return useQuery({
    queryKey: ["mojimori-admin", "kanji-check", trimmed, exceptId] as const,
    queryFn: async () => {
      const search = new URLSearchParams({ characters: trimmed });
      if (exceptId) search.set("exceptId", String(exceptId));
      return parseJson<AdminKanjiCheck>(await apiFetch(`/api/mojimori/admin/kanji-check?${search}`));
    },
    enabled: trimmed.length > 0,
    placeholderData: keepPreviousData,
  });
}

function useRefreshCatalog() {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: ["mojimori-admin"] });
    void queryClient.invalidateQueries({ queryKey: ["mojimori"] });
  };
}

export function useSaveAdminVocabulary() {
  const refresh = useRefreshCatalog();
  return useMutation({
    mutationFn: async ({ id, input }: { id: number | null; input: AdminVocabInput }) => {
      const res = await apiFetch(id ? `${BASE}/${id}` : BASE, {
        method: id ? "PUT" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      return parseJson<AdminVocabDetail>(res);
    },
    onSuccess: refresh,
  });
}

export function useDeleteAdminVocabulary() {
  const refresh = useRefreshCatalog();
  return useMutation({
    mutationFn: async (id: number) => {
      const res = await apiFetch(`${BASE}/${id}`, { method: "DELETE" });
      if (!res.ok) await parseJson(res);
    },
    onSuccess: refresh,
  });
}

/**
 * FreeWatch UG  —  https://www.freewatchug.online/
 *
 * The site no longer talks to the old mumowatch.ai.studio / pearlpix-api.onrender.com backends (both now answer 404).
 * It has its own API under https://www.freewatchug.online/api/v1:
 *
 *   GET /api/v1/dashboard           homepage extras (vjs, categories, totals)
 *   GET /api/v1/movies?q=&limit=&page=   catalogue rows (filters: q, vj, category)
 *   GET /api/v1/movie?id=           one row with full metadata and its embedded episodes
 *   GET /api/v1/series?code=        every episode of the group whose row id is `code`
 *   GET /api/v1/vjs                 the VJs and how many titles each has
 *
 * Note: the unfiltered /movies list and /search currently return nothing, so the catalogue is discovered by searching
 * single letters/digits through /movies?q=.
 */

const API = "https://www.freewatchug.online/api/v1";

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 Chrome/124.0 Safari/537.36",
  Referer: "https://www.freewatchug.online/",
  Origin: "https://www.freewatchug.online",
  Accept: "application/json",
};

// ── Types ─────────────────────────────────────────────────────────────────────

export interface FWMovieListItem {
  id: number;
  vid: number;
  title: string;
  image: string;
  vj: string;
  paid: boolean;
  subscriber: boolean;
  category_id: number;
  ldur: string;
  state: string;
  playingurl: string;
  /** the site files films and series rows apart; used when flattening the catalogue */
  is_series?: boolean;
  /** the section the row belongs to ("Action", "Series", …) */
  category?: string;
}

export interface FWSection {
  id: number;
  category: string;
  count: number;
}

export interface FWDashboard {
  sections: FWSection[];
  unique_movies: number;
  movies: FWMovieListItem[];
  banner?: FWMovieListItem;
}

export interface FWMovieDetail {
  id: number;
  title: string;
  image: string;
  vj: string;
  paid: string;
  subscriber: string;
  size: string;
  duration: string;
  description: string;
  playingurl: string;
  series_code: string;
  category_id: string;
  type: string;
  is_series: boolean;
  timestamp: string;
  state: string;
  ldur: string;
  /** the source says for certain this is a film (not a series episode) */
  isFilm?: boolean;
  /** a genre name the source gives directly */
  genreName?: string;
  year?: number | null;
}

export interface FWEpisode {
  id: number;
  title: string;
  series_code: string;
  type: string;
  category_id: string;
  image: string;
  size: string;
  vj: string;
  playingurl: string;
}

export interface FWSeries {
  series_code: string;
  base_name: string;
  count: number;
  episodes: FWEpisode[];
}

export interface FWSearchResult {
  query: string;
  total: number;
  movies: FWMovieDetail[];
  series: Array<{
    series_code: string;
    title: string;
    episodes: FWEpisode[];
  }>;
}

// ── Raw shapes returned by the new API ────────────────────────────────────────

interface RawEpisode {
  id: number;
  episodeNumber?: number;
  name?: string;
  title?: string;
  image?: string;
  playingurl?: string;
  streamUrl?: string;
  series_code?: string | number | null;
  category_id?: string | number;
  vj?: string;
  size?: string;
}

interface RawMovie {
  id: number;
  title?: string;
  vj?: string;
  category?: string;
  genres?: string[];
  category_id?: string | number;
  poster?: string;
  image?: string;
  backdrop?: string;
  overview?: string;
  description?: string;
  rating?: string | number;
  runtime?: string;
  duration?: string;
  year?: string | number;
  isTv?: boolean;
  is_series?: boolean;
  series_code?: string | number;
  streamUrl?: string;
  playingurl?: string;
  episodes?: RawEpisode[];
  timestamp?: string;
  state?: string;
  ldur?: string;
  size?: string;
}

// ── HTTP + cache ──────────────────────────────────────────────────────────────

async function apiJson<T>(path: string): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const res = await fetch(`${API}${path}`, { headers: HEADERS, signal: controller.signal });
      if (!res.ok) {
        // 403/429 from the site's firewall are usually momentary (rate limiting): retry them after a pause.
        const retryable = res.status === 403 || res.status === 408 || res.status === 425 || res.status === 429 || res.status >= 500;
        const error = Object.assign(new Error(`FreeWatch API ${path} → ${res.status}`), {
          fatal: !retryable,
          status: res.status,
          retryAfter: Number(res.headers.get("retry-after")) || 0,
        });
        throw error;
      }
      return (await res.json()) as T;
    } catch (e) {
      lastError = e;
      if ((e as { fatal?: boolean }).fatal) throw e;
      if (attempt < 3) {
        const err = e as { status?: number; retryAfter?: number };
        const wait = err.retryAfter ? err.retryAfter * 1000 : (err.status === 403 || err.status === 429 ? 2_000 : 500) * attempt;
        await new Promise((r) => setTimeout(r, wait));
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

interface CacheEntry<T> { data: T; ts: number }
const cache = new Map<string, CacheEntry<unknown>>();
const TTL = 60 * 60 * 1000;

function fromCache<T>(key: string): T | null {
  const e = cache.get(key) as CacheEntry<T> | undefined;
  return e && Date.now() - e.ts < TTL ? e.data : null;
}
function toCache<T>(key: string, data: T): T {
  cache.set(key, { data, ts: Date.now() });
  return data;
}

export function clearFreeWatchCache() { cache.clear(); }

// ── Mapping raw rows onto the shapes the rest of the app expects ─────────────

const isSeriesRow = (m: RawMovie): boolean =>
  Boolean(m.is_series || m.isTv || (m.category ?? "").toLowerCase() === "series");

const parseYear = (v: string | number | undefined): number | null => {
  const m = /(19\d{2}|20\d{2})/.exec(String(v ?? ""));
  return m ? Number(m[1]) : null;
};

/** The most useful genre the source gives: its section unless that is only "Series" / the dubbing tag. */
function genreOf(m: RawMovie): string | undefined {
  const skip = new Set(["series", "luganda dubbed", "tv"]);
  const fromList = (m.genres ?? []).find((g) => g && !skip.has(g.toLowerCase()));
  if (fromList) return fromList;
  if (m.category && !skip.has(m.category.toLowerCase())) return m.category;
  return undefined;
}

/** The name of the row's own episode when the API embeds it ("Sarpanch - Episode 1"). */
function ownEpisodeName(m: RawMovie): string | undefined {
  const own = (m.episodes ?? []).find((e) => Number(e.id) === Number(m.id));
  return own?.name || own?.title;
}

function toListItem(m: RawMovie): FWMovieListItem {
  return {
    id: Number(m.id),
    vid: Number(m.id),
    title: (isSeriesRow(m) ? ownEpisodeName(m) : undefined) || m.title || "",
    image: m.image || m.poster || "",
    vj: m.vj || "",
    paid: false,
    subscriber: false,
    category_id: Number(m.category_id ?? 0),
    ldur: m.ldur || "",
    state: m.state || "",
    playingurl: m.playingurl || m.streamUrl || "",
    is_series: isSeriesRow(m),
    category: m.category,
  };
}

function toDetail(m: RawMovie): FWMovieDetail {
  const series = isSeriesRow(m);
  return {
    id: Number(m.id),
    title: (series ? ownEpisodeName(m) : undefined) || m.title || "",
    image: m.image || m.poster || "",
    vj: m.vj || "",
    paid: "no",
    subscriber: "no",
    size: m.size || "",
    duration: m.duration || m.runtime || "",
    description: m.overview || m.description || "",
    playingurl: m.playingurl || m.streamUrl || "",
    // the new /series endpoint looks the group up by a row id, not the old series_code
    series_code: String(m.id),
    category_id: String(m.category_id ?? ""),
    type: series ? "series" : "movie",
    is_series: series,
    timestamp: m.timestamp || "",
    state: m.state || "",
    ldur: m.ldur || "",
    isFilm: !series,
    genreName: genreOf(m),
    year: parseYear(m.year),
  };
}

function toEpisode(id: number, title: string, m: RawMovie, e?: RawEpisode): FWEpisode {
  return {
    id,
    title: e?.name || e?.title || title || m.title || "",
    series_code: String(m.id),
    type: "series",
    category_id: String(m.category_id ?? ""),
    image: e?.image || m.image || m.poster || "",
    size: e?.size || m.size || "",
    vj: e?.vj || m.vj || "",
    playingurl: m.playingurl || m.streamUrl || e?.playingurl || e?.streamUrl || "",
  };
}

// ── Catalogue discovery ───────────────────────────────────────────────────────

const SEARCH_TERMS = [..."abcdefghijklmnopqrstuvwxyz0123456789"];

/**
 * Every row matching a query. The list endpoint caps a page at 100, so it is paged until a short page arrives. The
 * unfiltered list returns nothing, which is why discovery always passes a query.
 */
async function listMovies(query: string): Promise<RawMovie[]> {
  const out: RawMovie[] = [];
  const seen = new Set<number>();
  const LIMIT = 100;
  for (let page = 1; page <= 100; page++) {
    const j = await apiJson<{ success?: boolean; data?: RawMovie[] }>(
      `/movies?q=${encodeURIComponent(query)}&limit=${LIMIT}&page=${page}`
    );
    const rows = j.data ?? [];
    let added = 0;
    for (const m of rows) {
      const id = Number(m.id);
      if (!Number.isFinite(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(m);
      added++;
    }
    if (rows.length < LIMIT || added === 0) break;
  }
  return out;
}

function rawSearch(query: string): Promise<RawMovie[]> {
  const key = `rows:${query.toLowerCase()}`;
  const cached = fromCache<RawMovie[]>(key);
  if (cached) return Promise.resolve(cached);
  return listMovies(query).then((rows) => toCache(key, rows));
}

// ── Public API ────────────────────────────────────────────────────────────────

/** Builds the whole catalogue by searching single letters/digits, since the bare list is empty. Cached 1 hour. */
export async function fetchFullCatalog(
  onProgress?: (done: number, total: number) => void
): Promise<FWMovieListItem[]> {
  const cached = fromCache<FWMovieListItem[]>("full_catalog");
  if (cached) return cached;

  const seen = new Map<number, FWMovieListItem>();
  let done = 0;
  for (const q of SEARCH_TERMS) {
    try {
      for (const m of await rawSearch(q)) seen.set(Number(m.id), toListItem(m));
    } catch { /* skip a term that failed; it is retried on the next run */ }
    done++;
    onProgress?.(done, SEARCH_TERMS.length);
  }
  return toCache("full_catalog", [...seen.values()]);
}

function sectionsFrom(items: FWMovieListItem[]): FWSection[] {
  const by = new Map<number, FWSection>();
  for (const m of items) {
    const id = Number(m.category_id ?? 0);
    if (!id || !m.category) continue;
    const s = by.get(id) ?? { id, category: m.category, count: 0 };
    s.count++;
    by.set(id, s);
  }
  return [...by.values()].sort((a, b) => a.id - b.id);
}

/** Home dashboard — the catalogue plus the sections it is grouped into. */
export async function fetchDashboard(): Promise<FWDashboard> {
  const cached = fromCache<FWDashboard>("dashboard");
  if (cached) return cached;

  const movies = await fetchFullCatalog();
  const result: FWDashboard = {
    sections: sectionsFrom(movies),
    unique_movies: movies.length,
    movies,
    banner: movies[0],
  };
  return toCache("dashboard", result);
}

/**
 * Dashboard + full detail for every movie (title, vj, description, stream URL).
 * Fetches details in parallel batches of 10. Results are cached for 1 hour.
 */
export async function fetchDashboardWithDetails(
  onProgress?: (done: number, total: number) => void
): Promise<FWDashboard> {
  const cached = fromCache<FWDashboard>("dashboard_detail");
  if (cached) return cached;

  const dashboard = await fetchDashboard();
  const ids = dashboard.movies.map((m) => m.id);
  const total = ids.length;

  const BATCH = 10;
  const detailMap = new Map<number, FWMovieDetail>();

  for (let i = 0; i < ids.length; i += BATCH) {
    const batch = ids.slice(i, i + BATCH);
    const results = await Promise.allSettled(
      batch.map((id) => fetchMovieDetail(id))
    );
    for (const r of results) {
      if (r.status === "fulfilled") {
        detailMap.set(Number(r.value.id), r.value);
      }
    }
    onProgress?.(detailMap.size, total);
  }

  // Retry any that failed once more (rate-limit or fluke)
  const missing = ids.filter((id) => !detailMap.has(Number(id)));
  if (missing.length > 0) {
    const retries = await Promise.allSettled(
      missing.map((id) => fetchMovieDetail(id))
    );
    for (const r of retries) {
      if (r.status === "fulfilled") {
        detailMap.set(Number(r.value.id), r.value);
      }
    }
  }

  // Merge detail onto dashboard list items — keep item even if detail missing
  const merged = dashboard.movies.map((m) => {
    const d = detailMap.get(Number(m.id));
    if (!d) return m;
    return {
      ...m,
      title:      d.title      || m.title,
      vj:         d.vj         || m.vj,
      playingurl: d.playingurl || m.playingurl,
      is_series:  d.is_series  ?? false,
    } as FWMovieListItem;
  });

  const result: FWDashboard = { ...dashboard, movies: merged };
  return toCache("dashboard_detail", result);
}

/** Full movie detail including playingurl (direct MP4 / HLS) */
export async function fetchMovieDetail(id: number | string): Promise<FWMovieDetail> {
  const j = await apiJson<{ success?: boolean; data?: RawMovie }>(`/movie?id=${encodeURIComponent(String(id))}`);
  if (!j.data) throw new Error(`FreeWatch has no movie ${id}`);
  return toDetail(j.data);
}

/** "Your Honor Season 2: Episode 1" -> "Your Honor" (the title without its season / episode part) */
export function seriesBase(title: string): string {
  return title
    .replace(/[\s:\u2013\u2014-]*\b(season|series|episode|eps?\.?)\s*\d+[^]*$/i, "")
    .replace(/[\s:\u2013\u2014-]*\bs\d{1,2}\s*e\d{1,3}\b[^]*$/i, "")
    .replace(/[\s:\u2013\u2014-]+$/, "")
    .trim();
}

export const baseKey = (t: string) => seriesBase(t).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** [season, episode] read from a title; unknown parts are 0 */
export function seasonEpisode(title: string): [number, number] {
  const se = /\bs(\d{1,2})\s*e(\d{1,3})\b/i.exec(title);
  if (se) return [Number(se[1]), Number(se[2])];
  const season = /\b(?:season|series)\s*(\d+)/i.exec(title);
  const ep = /\b(?:episode|eps?\.?)\s*(\d+)/i.exec(title);
  return [season ? Number(season[1]) : 0, ep ? Number(ep[1]) : 0];
}

/**
 * Every episode FreeWatch has for a series. The new API groups episodes under the id of one of its rows, so `id` is
 * that row id (the `series_code` given by search/dashboard).
 */
export async function fetchSeries(id: number | string): Promise<FWSeries> {
  const j = await apiJson<{
    success?: boolean;
    data?: { id?: string; series_code?: string; episodes?: RawEpisode[] };
  }>(`/series?code=${encodeURIComponent(String(id))}`);
  const data = j.data ?? {};

  const carry = { id: Number(id), title: "" } as RawMovie;
  const episodes = (data.episodes ?? []).map((e) =>
    toEpisode(Number(e.id), e.name || e.title || "", carry, e)
  );
  episodes.sort((a, b) => {
    const [as, ae] = seasonEpisode(a.title);
    const [bs, be] = seasonEpisode(b.title);
    return as - bs || ae - be || a.id - b.id;
  });
  const name = episodes.length ? seriesBase(episodes[0].title) || episodes[0].title : "";
  return {
    series_code: String(data.series_code ?? data.id ?? id),
    base_name: name,
    count: episodes.length,
    episodes,
  };
}

/** Full-text search across movies and series */
export async function searchContent(query: string): Promise<FWSearchResult> {
  const key = query.toLowerCase();
  const cached = fromCache<FWSearchResult>(`search:${key}`);
  if (cached) return cached;

  const rows = await rawSearch(query);
  const movies: FWMovieDetail[] = [];
  const series = new Map<string, { series_code: string; title: string; episodes: FWEpisode[] }>();

  for (const m of rows) {
    if (isSeriesRow(m)) {
      // Group by the site's own series_code so rows of one series stay together, but expose the row id as the group's
      // series_code because that is what /series can look episodes up by.
      const groupKey = String(m.series_code ?? m.id);
      const group = series.get(groupKey) ?? {
        series_code: String(m.id),
        title: seriesBase(m.title || "") || m.title || "",
        episodes: [],
      };
      group.episodes.push(toEpisode(Number(m.id), ownEpisodeName(m) || m.title || "", m));
      series.set(groupKey, group);
    } else {
      movies.push(toDetail(m));
    }
  }

  const result: FWSearchResult = {
    query,
    total: movies.length + [...series.values()].reduce((n, s) => n + s.episodes.length, 0),
    movies,
    series: [...series.values()],
  };
  return toCache(`search:${key}`, result);
}

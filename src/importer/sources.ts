import { fetchDashboard, fetchMovieDetail, searchContent } from "../scrapers/freewatch";
import * as mltv from "../scrapers/mlegacytv";
import * as unseen from "../scrapers/unseen.africa";
import { cleanVj, normalizeTitle } from "./parse";
import type { ImportPriority } from "./importer";

/** What the importer needs to know about one film or one series episode, whichever site it came from. */
export interface SourceDetail {
  title: string;
  vj?: string | null;
  playingurl?: string | null;
  size?: string | null;
  duration?: string | null;
  image?: string | null;
  description?: string | null;
  category_id?: number | string | null;
  timestamp?: string | null;
  /** a genre name the source gives directly (used when TMDB does not decide it) */
  genreName?: string;
  year?: number | null;
  /** TMDB id when the source already knows it */
  tmdbId?: string;
  /** the source says for certain that this is a film, not an episode */
  isFilm?: boolean;
  /** set when the source says exactly which series, season and episode this is (otherwise it is read from the title) */
  episode?: { base: string; season: number; episode: number; title?: string; overview?: string };
}

/** A series that already exists on the platform, with the episodes it has per season. */
export interface ExistingSeries {
  id: string;
  title: string;
  vjName: string;
  tree: Map<number, { id: string; episodes: Set<number> }>;
}

export interface Source {
  name: "freewatch" | "mlegacytv" | "unseen";
  label: string;
  /** sent to the video host only if it refuses a request without it */
  referer: string;
  /** names what is missing from the environment for this source (empty = ready) */
  missing(): string[];
  /** every id worth looking at, and how many entries share a group (FreeWatch only) */
  discover(note: (message: string) => void): Promise<{ ids: string[]; groupSize: Map<string, number> }>;
  detail(id: string): Promise<SourceDetail | null>;
  /** turns ids given by hand into the ids to process (e.g. a whole series into its episodes) */
  expand?(ids: string[]): Promise<string[]>;
  /** ids of episodes the source has that these existing platform series do not have yet */
  missingEpisodes?(series: ExistingSeries[], note: (message: string) => void): Promise<string[]>;
  /** category id -> genre name for sources that give genres as categories */
  sections(): Promise<Map<number, string>>;
  /** reorders ids before importing (e.g. popular genres and the chosen media first) */
  order?(ids: string[], priority: ImportPriority): string[];
}

const GENRE_BY_SECTION: Record<string, string> = {
  action: "Action",
  "action and adventure": "Action",
  "action adventure": "Action",
  "sci fi": "Science Fiction",
  scifi: "Science Fiction",
  "science fiction": "Science Fiction",
  romance: "Romance",
  romantic: "Romance",
  horror: "Horror",
  drama: "Drama",
  comedy: "Comedy",
  comedies: "Comedy",
  thriller: "Thriller",
  "thriller suspense": "Thriller",
  animation: "Animation",
  cartoon: "Animation",
  crime: "Crime",
  adventure: "Adventure",
  fantasy: "Fantasy",
  war: "War",
  documentary: "Documentary",
  mystery: "Mystery",
  history: "History",
  historical: "History",
  biography: "Biography",
  biopic: "Biography",
  musical: "Music",
  music: "Music",
  western: "Western",
  family: "Family",
  kids: "Family",
};

export function freewatchSource(): Source {
  return {
    name: "freewatch",
    label: "FreeWatch UG",
    referer: "https://www.freewatchug.online/",
    missing: () => [],

    async discover(note) {
      // FreeWatch is a films-only source here: its series rows (and their episodes) are left alone.
      const ids = new Set<number>();
      try {
        for (const m of (await fetchDashboard()).movies) {
          if (!m.is_series) ids.add(Number(m.id));
        }
      } catch (e) {
        note(`The home page could not be read (${e instanceof Error ? e.message : e}); using search only`);
      }
      const terms = [..."abcdefghijklmnopqrstuvwxyz0123456789", ...(process.env.IMPORT_SEARCH_TERMS ?? "").split(",").map((t) => t.trim()).filter(Boolean)];
      for (let i = 0; i < terms.length; i += 4) {
        const batch = terms.slice(i, i + 4);
        const results = await Promise.allSettled(batch.map((t) => searchContent(t)));
        for (const r of results) {
          if (r.status !== "fulfilled") continue;
          for (const m of r.value.movies ?? []) ids.add(Number(m.id));
        }
      }
      return { ids: [...ids].filter((n) => Number.isFinite(n) && n > 0).map(String), groupSize: new Map<string, number>() };
    },

    detail: (id) => fetchMovieDetail(id),

    async sections() {
      const map = new Map<number, string>();
      try {
        for (const s of (await fetchDashboard()).sections) {
          const g = GENRE_BY_SECTION[normalizeTitle(s.category)];
          if (g) map.set(s.id, g);
        }
      } catch {
        /* genres then come from the metadata match alone */
      }
      return map;
    },
  };
}

const yearOf = (iso: string | null | undefined): number | null => {
  const y = Number((iso ?? "").slice(0, 4));
  return y >= 1900 && y <= 2100 ? y : null;
};
/** MlegacyTV gives a bare number of minutes ("106"); the importer reads a bare number as seconds */
const mins = (d: string | undefined): string => (d && /^\d{1,3}$/.test(d.trim()) ? `${d.trim()} min` : d ?? "");
const numericTmdb = (v: string | undefined): string | undefined => (v && /^\d+$/.test(v.trim()) ? v.trim() : undefined);

/** MlegacyTV: a Supabase-backed catalogue that lists every film and every series with all of its seasons and episodes. */
export function mlegacySource(env: NodeJS.ProcessEnv = process.env): Source {
  // filled while discovering, so reading a detail later needs no further request
  const details = new Map<string, SourceDetail>();
  // what the import order needs: which media is chosen, and popular genres before the rest
  const meta = new Map<string, { series: boolean; priority: boolean }>();

  const priorityEnv = env.MLEGACYTV_PRIORITY_GENRES;
  const priorityWords = (priorityEnv === undefined ? "action,adventure,thriller,family,horror,mystery,detective" : priorityEnv)
    .split(",")
    .map((g) => normalizeTitle(g))
    .filter(Boolean);
  const isPriorityGenre = (genres: string[] | undefined, category: string | undefined): boolean => {
    const names = [...(genres ?? []), category ?? ""].map((g) => normalizeTitle(g)).filter(Boolean);
    return priorityWords.some((word) => names.some((name) => name === word || name.includes(word)));
  };

  /** Every usable episode of a series, with the numbers and detail the importer needs. */
  const seriesEpisodes = (full: mltv.MLTVSeriesDetail) => {
    const out: { id: string; season: number; episode: number; detail: SourceDetail }[] = [];
    full.seasons.forEach((season, si) => {
      if (season.published === false) return;
      const seasonNumber = season.order ?? (Number(/\d+/.exec(season.title)?.[0]) || si + 1);
      season.episodes.forEach((ep, ei) => {
        if (!ep.playingurl || ep.published === false) return;
        const episodeNumber = ep.order ?? ei + 1;
        const id = `e:${ep.id}`;
        meta.set(id, { series: true, priority: isPriorityGenre(full.genre, full.category) });
        out.push({
          id,
          season: seasonNumber,
          episode: episodeNumber,
          detail: {
            title: `${full.title} S${seasonNumber} E${episodeNumber}`,
            vj: full.vj_name,
            playingurl: ep.playingurl,
            duration: mins(ep.runtime),
            image: ep.image || full.cover || full.image,
            description: full.overview,
            genreName: full.genre?.[0] || full.category || undefined,
            year: yearOf(full.release_date),
            episode: { base: full.title, season: seasonNumber, episode: episodeNumber, title: ep.title, overview: ep.overview },
            tmdbId: numericTmdb(full.tmdb_id),
          },
        });
      });
    });
    return out;
  };

  /** Reads one series with every season and episode into `details`. */
  const readSeries = async (seriesId: string): Promise<void> => {
    const full = await mltv.fetchSeries(seriesId).catch(() => null);
    if (!full) return;
    for (const ep of seriesEpisodes(full)) details.set(ep.id, ep.detail);
  };


  return {
    name: "mlegacytv",
    label: "MlegacyTV",
    referer: "https://mlegacytv.com/",
    missing: () => [
      "MLEGACYTV_SUPABASE_URL",
      "MLEGACYTV_SUPABASE_KEY",
      ...mltv.playbackCredentialsMissing(),
    ].filter((k) => !(env[k] ?? "").trim()),

    async discover(note) {
      details.clear();
      meta.clear();
      const PAGE = 1000;

      // films
      for (let offset = 0; ; offset += PAGE) {
        const page = await mltv.fetchCatalog({ type: "movies", limit: PAGE, offset });
        for (const m of page.movies) {
          if (!m.playingurl) continue;
          const id = `m:${m.id}`;
          meta.set(id, { series: false, priority: isPriorityGenre(m.genre, m.category) });
          details.set(id, {
            title: m.title,
            vj: m.vj_name,
            playingurl: m.playingurl,
            duration: mins(m.duration),
            image: m.cover || m.image,
            description: m.overview,
            genreName: m.genre[0] || m.category || undefined,
            year: m.year,
            tmdbId: numericTmdb(m.tmdb_id),
            isFilm: true,
          });
        }
        note(`Reading MlegacyTV films… ${details.size} found`);
        if (page.movies.length < PAGE) break;
      }

      // series: every season and episode
      const seriesList: mltv.MLTVSeries[] = [];
      for (let offset = 0; ; offset += PAGE) {
        const page = await mltv.fetchCatalog({ type: "series", limit: PAGE, offset });
        seriesList.push(...page.series);
        if (page.series.length < PAGE) break;
      }
      let done = 0;
      let next = 0;
      const worker = async () => {
        for (;;) {
          const s = seriesList[next++];
          if (!s) return;
          note(`Reading MlegacyTV series… ${++done} of ${seriesList.length}`);
          await readSeries(s.id);
        }
      };
      await Promise.all(Array.from({ length: 4 }, worker));
      return { ids: [...details.keys()], groupSize: new Map() };
    },

    async missingEpisodes(series, note) {
      const keyOf = (title: string, vj: string) => `${normalizeTitle(title)}|${normalizeTitle(cleanVj(vj))}`;
      const byKey = new Map<string, mltv.MLTVSeries[]>();
      const PAGE = 1000;
      for (let offset = 0; ; offset += PAGE) {
        const page = await mltv.fetchCatalog({ type: "series", limit: PAGE, offset });
        for (const s of page.series) {
          const key = keyOf(s.title, s.vj_name);
          const list = byKey.get(key) ?? [];
          list.push(s);
          byKey.set(key, list);
        }
        if (page.series.length < PAGE) break;
      }

      const ids = new Set<string>();
      let checked = 0;
      let next = 0;
      const worker = async () => {
        for (;;) {
          const existing = series[next++];
          if (!existing) return;
          note(`Checking existing series for missing episodes (${++checked} of ${series.length})…`);
          for (const candidate of byKey.get(keyOf(existing.title, existing.vjName)) ?? []) {
            const full = await mltv.fetchSeries(candidate.id).catch(() => null);
            if (!full) continue;
            for (const ep of seriesEpisodes(full)) {
              details.set(ep.id, ep.detail);
              if (!existing.tree.get(ep.season)?.episodes.has(ep.episode)) ids.add(ep.id);
            }
          }
        }
      };
      await Promise.all(Array.from({ length: 4 }, worker));
      return [...ids];
    },

    async expand(ids) {
      const out: string[] = [];
      for (const id of ids) {
        if (id.startsWith("s:")) {
          const before = new Set(details.keys());
          await readSeries(id.slice(2));
          out.push(...[...details.keys()].filter((k) => !before.has(k) && k.startsWith("e:")));
        } else out.push(id);
      }
      return out;
    },

    async detail(id) {
      const known = details.get(id);
      if (known) return { ...known, playingurl: await mltv.resolvePlaybackUrl(known.playingurl) };
      // a single film asked for by id ("m:<uuid>") without a full discovery
      if (id.startsWith("m:")) {
        const m = await mltv.fetchMovie(id.slice(2));
        if (!m || !m.playingurl) return null;
        return { title: m.title, vj: m.vj_name, playingurl: await mltv.resolvePlaybackUrl(m.playingurl), duration: mins(m.duration), image: m.cover || m.image, description: m.overview, genreName: m.genre[0] || m.category || undefined, year: m.year, tmdbId: numericTmdb(m.tmdb_id), isFilm: true };
      }
      return null;
    },

    order(ids, priority = "movies") {
      // films (or series, when chosen) first; within each group the popular genres come before the rest
      const moviesFirst = priority !== "series";
      const bucket = (id: string): number => {
        const known = meta.get(id);
        const series = known ? known.series : id.startsWith("e:") || id.startsWith("s:");
        const priorityGenre = known ? known.priority : false;
        const chosen = moviesFirst ? !series : series;
        return (chosen ? 0 : 2) + (priorityGenre ? 0 : 1);
      };
      return ids
        .map((id, index) => ({ id, index, bucket: bucket(id) }))
        .sort((a, b) => a.bucket - b.bucket || a.index - b.index)
        .map((entry) => entry.id);
    },

    sections: async () => new Map<number, string>(),
  };
}

export function unseenSource(env: NodeJS.ProcessEnv = process.env): Source {
  // filled while discovering, so reading a detail later needs no further request
  const details = new Map<string, SourceDetail>();
  // what the import order needs: which media is chosen, and popular genres before the rest
  const meta = new Map<string, { series: boolean; priority: boolean }>();

  const priorityEnv = env.UNSEEN_PRIORITY_GENRES;
  const priorityWords = (priorityEnv === undefined ? "action,adventure,thriller,family,horror,mystery,detective" : priorityEnv)
    .split(",")
    .map((g) => normalizeTitle(g))
    .filter(Boolean);
  const isPriorityGenre = (genres: string[] | undefined, category: string | undefined): boolean => {
    const names = [...(genres ?? []), category ?? ""].map((g) => normalizeTitle(g)).filter(Boolean);
    return priorityWords.some((word) => names.some((name) => name === word || name.includes(word)));
  };

  /** Every usable episode of a series, with the numbers and detail the importer needs. */
  const seriesEpisodes = (full: unseen.UNTVSeriesDetail) => {
    const out: { id: string; season: number; episode: number; detail: SourceDetail }[] = [];
    full.seasons.forEach((season, si) => {
      if (season.published === false) return;
      const seasonNumber = season.order ?? (Number(/\d+/.exec(season.title)?.[0]) || si + 1);
      season.episodes.forEach((ep, ei) => {
        if (!ep.playingurl || ep.published === false) return;
        const episodeNumber = ep.order ?? ei + 1;
        const id = `e:${ep.id}`;
        meta.set(id, { series: true, priority: isPriorityGenre(full.genre, full.category) });
        out.push({
          id,
          season: seasonNumber,
          episode: episodeNumber,
          detail: {
            title: `${full.title} S${seasonNumber} E${episodeNumber}`,
            vj: full.vj_name,
            playingurl: ep.playingurl,
            duration: ep.runtime ? `${ep.runtime} min` : undefined,
            image: ep.image || full.cover || full.image,
            description: full.overview,
            genreName: full.genre?.[0] || full.category || undefined,
            year: full.release_date ? Number(full.release_date?.slice(0, 4)) : undefined,
            episode: { base: full.title, season: seasonNumber, episode: episodeNumber, title: ep.title, overview: ep.overview },
            tmdbId: numericTmdb(full.tmdb_id),
          },
        });
      });
    });
    return out;
  };

  /** Reads one series with every season and episode into `details`. */
  const readSeries = async (seriesId: string): Promise<void> => {
    const full = await unseen.fetchSeries(seriesId).catch(() => null);
    if (!full) return;
    for (const ep of seriesEpisodes(full)) details.set(ep.id, ep.detail);
  };


  return {
    name: "unseen",
    label: "UnseenTV",
    referer: "https://unseen.africa/",
    missing: () => [
      "UNSEEN_SUPABASE_URL",
      "UNSEEN_SUPABASE_KEY",
      ...unseen.playbackCredentialsMissing(),
    ].filter((k) => !(env[k] ?? "").trim()),

    async discover(note) {
      details.clear();
      meta.clear();
      const PAGE = 1000;

      // films
      for (let offset = 0; ; offset += PAGE) {
        const page = await unseen.fetchCatalog({ type: "movies", limit: PAGE, offset });
        for (const m of page.movies) {
          if (!m.playingurl) continue;
          const id = `m:${m.id}`;
          meta.set(id, { series: false, priority: isPriorityGenre(m.genre, m.category) });
          details.set(id, {
            title: m.title,
            vj: m.vj_name,
            playingurl: m.playingurl,
            duration: m.duration ? `${m.duration} min` : undefined,
            image: m.cover || m.image,
            description: m.overview,
            genreName: m.genre[0] || m.category || undefined,
            year: m.year,
            tmdbId: m.tmdb_id,
            isFilm: true,
          });
        }
        note(`Reading UnseenTV films… ${details.size} found`);
        if (page.movies.length < PAGE) break;
      }

      // series: every season and episode
      const seriesList: unseen.UNTVSeries[] = [];
      for (let offset = 0; ; offset += PAGE) {
        const page = await unseen.fetchCatalog({ type: "series", limit: PAGE, offset });
        seriesList.push(...page.series);
        if (page.series.length < PAGE) break;
      }
      let done = 0;
      let next = 0;
      const worker = async () => {
        for (;;) {
          const s = seriesList[next++];
          if (!s) return;
          note(`Reading UnseenTV series… ${++done} of ${seriesList.length}`);
          await readSeries(s.id);
        }
      };
      await Promise.all(Array.from({ length: 4 }, worker));
      return { ids: [...details.keys()], groupSize: new Map() };
    },

    async missingEpisodes(series, note) {
      const keyOf = (title: string, vj: string) => `${normalizeTitle(title)}|${normalizeTitle(unseen.cleanVj(vj))}`;
      const byKey = new Map<string, unseen.UNTVSeries[]>();
      const PAGE = 1000;
      for (let offset = 0; ; offset += PAGE) {
        const page = await unseen.fetchCatalog({ type: "series", limit: PAGE, offset });
        for (const s of page.series) {
          const key = keyOf(s.title, s.vj_name);
          const list = byKey.get(key) ?? [];
          list.push(s);
          byKey.set(key, list);
        }
        if (page.series.length < PAGE) break;
      }

      const ids = new Set<string>();
      let checked = 0;
      let next = 0;
      const worker = async () => {
        for (;;) {
          const existing = series[next++];
          if (!existing) return;
          note(`Checking existing series for missing episodes (${++checked} of ${series.length})…`);
          for (const candidate of byKey.get(keyOf(existing.title, existing.vjName)) ?? []) {
            const full = await unseen.fetchSeries(candidate.id).catch(() => null);
            if (!full) continue;
            for (const ep of unseen.seriesEpisodes(full)) {
              details.set(ep.id, ep.detail);
              if (!existing.tree.get(ep.season)?.episodes.has(ep.episode)) ids.add(ep.id);
            }
          }
        }
      };
      await Promise.all(Array.from({ length: 4 }, worker));
      return [...ids];
    },

    async expand(ids) {
      const out: string[] = [];
      for (const id of ids) {
        if (id.startsWith("s:")) {
          const before = new Set(details.keys());
          await readSeries(id.slice(2));
          out.push(...[...details.keys()].filter((k) => !before.has(k) && k.startsWith("e:")));
        } else out.push(id);
      }
      return out;
    },

    async detail(id) {
      const known = details.get(id);
      if (known) return { ...known, playingurl: await unseen.resolvePlaybackUrl(known.playingurl) };
      // a single film asked for by id ("m:<uuid>") without a full discovery
      if (id.startsWith("m:")) {
        const m = await unseen.fetchMovie(id.slice(2));
        if (!m || !m.playingurl) return null;
        return { title: m.title, vj: m.vj_name, playingurl: await unseen.resolvePlaybackUrl(m.playingurl), duration: m.duration ? `${m.duration} min` : undefined, image: m.cover || m.image, description: m.overview, genreName: m.genre[0] || m.category || undefined, year: m.year, tmdbId: m.tmdb_id, isFilm: true };
      }
      return null;
    },

    order(ids, priority = "movies") {
      // films (or series, when chosen) first; within each group the popular genres come before the rest
      const moviesFirst = priority !== "series";
      const bucket = (id: string): number => {
        const known = meta.get(id);
        const series = known ? known.series : id.startsWith("e:") || id.startsWith("s:");
        const priorityGenre = known ? known.priority : false;
        const chosen = moviesFirst ? !series : series;
        return (chosen ? 0 : 2) + (priorityGenre ? 0 : 1);
      };
      return ids
        .map((id, index) => ({ id, index, bucket: bucket(id) }))
        .sort((a, b) => a.bucket - b.bucket || a.index - b.index)
        .map((entry) => entry.id);
    },

    sections: async () => new Map<number, string>(),
  };
}

export function sourceByName(name: string | undefined): Source {
  if (name === "mlegacytv") return mlegacySource();
  if (name === "unseen") return unseenSource();
  return freewatchSource();
}

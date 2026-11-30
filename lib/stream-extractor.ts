/**
 * CineStream Multi-Source Hybrid Direct & Cloud Stream Extractor Engine
 * Combines Direct HLS Multi-Audio Stream Extraction (VixSrc + NetMirror Audio Fusion),
 * Direct 1080p MP4 Extraction (MovieBox), and Verified Multi-Server Cloud Embeds.
 */

import { resolveLanguageInfo } from "./languages";
import { ExtraAudioTrack } from "./stream-crypto";

export interface SubtitleTrack {
  label: string;
  lang: string;
  url: string;
  format: string;
}

export interface AudioTrack {
  label: string;
  lang: string;
  url?: string;
  default?: boolean;
}

export interface QualityVariant {
  quality: string;
  resolution: string;
  bandwidth: number;
  url: string;
}

export interface StreamData {
  success: boolean;
  title?: string;
  masterPlaylistUrl: string;
  embedUrl?: string;
  format?: "hls" | "mp4";
  qualities: QualityVariant[];
  subtitles: SubtitleTrack[];
  audioTracks: AudioTrack[];
  provider: string;
  referer: string;
  isAbuseVideo?: boolean;
  extraAudio?: ExtraAudioTrack[];
}

// In-memory caches
const streamCache = new Map<string, { data: StreamData; expiresAt: number }>();
const tmdbMetaCache = new Map<
  string,
  { title: string; year: string; origLang: string; expiresAt: number }
>();

// Anti-abuse & dead-proxy circuit breakers
let netMirrorCooldownUntil = 0;
let proxyCooldownUntil = 0;

const netMirrorCache = new Map<string, { data: StreamData | null; expiresAt: number }>();
const netMirrorInFlight = new Map<string, Promise<StreamData | null>>();
const vixSrcCache = new Map<string, { data: StreamData | null; expiresAt: number }>();
const vixSrcInFlight = new Map<string, Promise<StreamData | null>>();
const movieBoxCache = new Map<string, { data: StreamData | null; expiresAt: number }>();
const movieBoxInFlight = new Map<string, Promise<StreamData | null>>();

let cachedMovieBoxToken: { token: string; expiresAt: number } | null = null;
let movieBoxTokenInFlight: Promise<string | null> | null = null;

const DEFAULT_NETMIRROR_BASE = "https://net52.cc";
const MOVIEBOX_API_BASE = "https://h5-api.aoneroom.com";
const MOVIEBOX_WEB_BASE = "https://moviebox.ac";

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36";

export const NETMIRROR_AUTH_TOKEN =
  process.env.NETMIRROR_COOKIE ||
  "14840b2ca5ff6340cc40594ea2b47171%3A%3Adb15a6012f2c06027ce4d0b198f5acca%3A%3A1789689641%3A%3Akp%3A%3Ap";

export const CF_WORKER_PROXY =
  process.env.STREAM_PROXY_URL ||
  process.env.DENO_PROXY_URL ||
  process.env.CLOUDFLARE_WORKER_PROXY_URL ||
  "";

export function proxifyUrl(targetUrl: string): string {
  if (!CF_WORKER_PROXY || proxyCooldownUntil > Date.now()) return targetUrl;
  return `${CF_WORKER_PROXY}?url=${encodeURIComponent(targetUrl)}`;
}

async function fetchWithOptionalProxy(
  targetUrl: string,
  init?: RequestInit,
): Promise<Response> {
  try {
    const directRes = await fetch(targetUrl, init);
    if (directRes.ok || directRes.status === 404 || directRes.status === 429) {
      return directRes;
    }
    // If proxy is disabled or in cooldown (e.g. 503 USAGE_EXCEEDED / 403), return direct response
    if (!CF_WORKER_PROXY || proxyCooldownUntil > Date.now()) {
      return directRes;
    }
    try {
      const proxyRes = await fetch(proxifyUrl(targetUrl), {
        ...init,
        signal: AbortSignal.timeout(3000),
      });
      if (proxyRes.status === 503 || proxyRes.status === 403) {
        proxyCooldownUntil = Date.now() + 10 * 60 * 1000;
        return directRes;
      }
      return proxyRes;
    } catch {
      proxyCooldownUntil = Date.now() + 5 * 60 * 1000;
      return directRes;
    }
  } catch (directErr) {
    if (!CF_WORKER_PROXY || proxyCooldownUntil > Date.now()) {
      throw directErr;
    }
    const proxyRes = await fetch(proxifyUrl(targetUrl), {
      ...init,
      signal: AbortSignal.timeout(3500),
    });
    if (proxyRes.status === 503 || proxyRes.status === 403) {
      proxyCooldownUntil = Date.now() + 10 * 60 * 1000;
    }
    return proxyRes;
  }
}

export async function getActiveNetMirrorBase(): Promise<string> {
  return DEFAULT_NETMIRROR_BASE;
}

const VIXSRC_BASE = "https://vixsrc.to";
const VIXSRC_HEADERS = {
  "User-Agent": BROWSER_UA,
  Accept: "application/json, text/javascript, */*; q=0.01",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: VIXSRC_BASE,
  Origin: VIXSRC_BASE,
};

export interface ServerOption {
  id: string;
  name: string;
  badge: string;
  description: string;
}

export const AVAILABLE_SERVERS: ServerOption[] = [
  {
    id: "server1",
    name: "Server 1 (CineStream Direct HD)",
    badge: "Direct HLS",
    description: "Ad-free direct HLS stream with multi-audio & subtitles",
  },
  {
    id: "server2",
    name: "Server 2 (MovieBox Direct 1080p)",
    badge: "1080p MP4",
    description: "Direct ad-free 1080p MP4 stream with Hindi & English dubs",
  },
  {
    id: "server3",
    name: "Server 3 (VidLink Cloud HD)",
    badge: "Cloud HD",
    description: "Fast modern cloud player with multi-subtitles",
  },
  {
    id: "server4",
    name: "Server 4 (VidSrc Cloud HD)",
    badge: "Fast HD",
    description: "High-speed cloud backup stream",
  },
  {
    id: "server5",
    name: "Server 5 (MultiEmbed VIP)",
    badge: "Backup HD",
    description: "Global cloud stream backup",
  },
];

/**
 * Universal Multi-Server Embed URL Generator
 * Generates verified cloud embed URLs for each server
 */
export function getEmbedFallbackUrl(
  tmdbId: string,
  type: "movie" | "tv" = "movie",
  season = 1,
  episode = 1,
  serverId = "server1",
  lang?: string,
): string {
  const cleanId = tmdbId.split("-")[0];
  void lang;

  switch (serverId) {
    case "server1":
      // VidLink (Fast, 1080p, Subtitles, Clean modern player)
      return type === "movie"
        ? `https://vidlink.pro/movie/${cleanId}?primaryColor=ff6a00&secondaryColor=111115&iconColor=ffffff&autoplay=true`
        : `https://vidlink.pro/tv/${cleanId}/${season}/${episode}?primaryColor=ff6a00&secondaryColor=111115&iconColor=ffffff&autoplay=true`;

    case "server2":
      // VidSrc.su (Ultra-fast modern HTML5 player)
      return type === "movie"
        ? `https://vidsrc.su/embed/movie/${cleanId}`
        : `https://vidsrc.su/embed/tv/${cleanId}/${season}/${episode}`;

    case "server3":
      // VidLink Cloud HD
      return type === "movie"
        ? `https://vidlink.pro/movie/${cleanId}?primaryColor=ff6a00&secondaryColor=111115&iconColor=ffffff&autoplay=true`
        : `https://vidlink.pro/tv/${cleanId}/${season}/${episode}?primaryColor=ff6a00&secondaryColor=111115&iconColor=ffffff&autoplay=true`;

    case "server4":
      // VidFast Cloud HD
      return type === "movie"
        ? `https://vidfast.pro/movie/${cleanId}`
        : `https://vidfast.pro/tv/${cleanId}/${season}/${episode}`;

    case "server5":
      // MultiEmbed VIP Backup
      return type === "movie"
        ? `https://multiembed.mov/?video_id=${cleanId}&tmdb=1`
        : `https://multiembed.mov/?video_id=${cleanId}&tmdb=1&s=${season}&e=${episode}`;

    default:
      return type === "movie"
        ? `https://vidlink.pro/movie/${cleanId}?primaryColor=ff6a00&secondaryColor=111115&iconColor=ffffff&autoplay=true`
        : `https://vidlink.pro/tv/${cleanId}/${season}/${episode}?primaryColor=ff6a00&secondaryColor=111115&iconColor=ffffff&autoplay=true`;
  }
}

/**
 * Shared cached TMDB metadata lookup (title, year, original_language)
 */
async function getTmdbMeta(
  tmdbId: string,
  type: "movie" | "tv",
): Promise<{ title: string; year: string; origLang: string } | null> {
  const key = `${type}_${tmdbId}`;
  const cached = tmdbMetaCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return { title: cached.title, year: cached.year, origLang: cached.origLang };
  }

  try {
    const tmdbKey =
      process.env.NEXT_PUBLIC_TMDB_API_KEY || "5245a1d2be9af4eb9394a1546fbe5de3";
    const tmdbUrl = `https://api.themoviedb.org/3/${type}/${tmdbId}?api_key=${tmdbKey}`;
    const tmdbRes = await fetch(tmdbUrl, { signal: AbortSignal.timeout(5000) });
    if (!tmdbRes.ok) return null;
    const data = await tmdbRes.json();
    const title = data.title || data.name || "";
    const date = data.release_date || data.first_air_date || "";
    const year = date ? date.split("-")[0] : "";
    const origLang = data.original_language || "en";
    if (!title) return null;

    tmdbMetaCache.set(key, {
      title,
      year,
      origLang,
      expiresAt: Date.now() + 6 * 60 * 60 * 1000,
    });
    return { title, year, origLang };
  } catch {
    return null;
  }
}

/**
 * Mints and caches a live MovieBox session token from the official gateway
 */
async function getMovieBoxToken(forceRefresh = false): Promise<string | null> {
  if (!forceRefresh && cachedMovieBoxToken && cachedMovieBoxToken.expiresAt > Date.now()) {
    return cachedMovieBoxToken.token;
  }
  if (!forceRefresh && movieBoxTokenInFlight) {
    return movieBoxTokenInFlight;
  }

  const task = (async (): Promise<string | null> => {
    try {
      const res = await fetch(`${MOVIEBOX_API_BASE}/wefeed-h5api-bff/home`, {
        headers: {
          "User-Agent": MOBILE_UA,
          "Content-Type": "application/json",
          Referer: `${MOVIEBOX_WEB_BASE}/`,
        },
        signal: AbortSignal.timeout(6000),
      });

      const xUser = res.headers.get("x-user") || res.headers.get("X-User");
      if (!xUser) return null;
      const parsed = JSON.parse(xUser);
      if (parsed && typeof parsed.token === "string" && parsed.token.length > 30) {
        cachedMovieBoxToken = {
          token: parsed.token,
          expiresAt: Date.now() + 45 * 60 * 1000,
        };
        return parsed.token;
      }
      return null;
    } catch {
      return null;
    } finally {
      movieBoxTokenInFlight = null;
    }
  })();

  movieBoxTokenInFlight = task;
  return task;
}

/**
 * Strategy 1: MovieBox Direct 1080p MP4 Extractor
 * Supports Hollywood, TV Series, Bollywood, and Hindi Dubbed content in 1080p/720p/480p MP4.
 */
async function extractMovieBoxStream(
  tmdbId: string,
  type: "movie" | "tv",
  season: number,
  episode: number,
  lang?: string,
): Promise<StreamData | null> {
  const wantsHindi = Boolean(
    lang && (lang.toLowerCase().includes("hin") || lang.toLowerCase() === "hi"),
  );
  const cacheKey = `mb_${type}_${tmdbId}_${season}_${episode}_${wantsHindi ? "hin" : "def"}`;
  const cached = movieBoxCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const inFlight = movieBoxInFlight.get(cacheKey);
  if (inFlight) return inFlight;

  const task = (async (): Promise<StreamData | null> => {
    try {
      const [meta, initialToken] = await Promise.all([
        getTmdbMeta(tmdbId, type),
        getMovieBoxToken(false),
      ]);
      if (!meta || !meta.title || !initialToken) return null;

      let token = initialToken;
      const buildHeaders = (tok: string, referer = `${MOVIEBOX_WEB_BASE}/`) => ({
        "User-Agent": MOBILE_UA,
        "Content-Type": "application/json",
        "X-No-High-Risk-Restrict": "1",
        "x-auth-token": tok,
        Authorization: `Bearer ${tok}`,
        Cookie: `token=${tok};`,
        Referer: referer,
      });

      const searchKeyword = wantsHindi ? `${meta.title} Hindi` : meta.title;
      const doSearch = async (keyword: string) => {
        const res = await fetch(`${MOVIEBOX_API_BASE}/wefeed-h5api-bff/subject/search`, {
          method: "POST",
          headers: buildHeaders(token),
          body: JSON.stringify({
            keyword,
            page: 1,
            perPage: 10,
            subjectType: type === "movie" ? 1 : 2,
          }),
          signal: AbortSignal.timeout(6000),
        });
        if (!res.ok) return [];
        const json = await res.json().catch(() => null);
        return Array.isArray(json?.data?.items) ? json.data.items : [];
      };

      let items = await doSearch(searchKeyword);
      if (items.length === 0 && wantsHindi) {
        items = await doSearch(meta.title);
      }
      if (items.length === 0) return null;

      const normTitle = meta.title.toLowerCase().replace(/[^a-z0-9]/g, "");
      const isOriginalHindi = meta.origLang === "hi" || meta.origLang === "hin";

      // Score candidates so we pick the exact movie/show and desired audio language
      const scored = items
        .map((item: any) => {
          const rawTitle = String(item.title || "");
          const isHindiTagged = /\[hindi\]|\(hindi\)|\bhindi\b/i.test(rawTitle);
          const stripped = rawTitle
            .replace(/\[[^\]]*\]/g, "")
            .replace(/\bs\d+\s*[-–]\s*s\d+\b/gi, "")
            .replace(/\bseason\s*\d+\b/gi, "")
            .toLowerCase()
            .replace(/[^a-z0-9]/g, "");

          let score = 0;
          if (stripped === normTitle) score += 100;
          else if (stripped.startsWith(normTitle) || normTitle.startsWith(stripped)) score += 60;
          else if (stripped.includes(normTitle)) score += 30;
          else return { item, score: -1, isHindiTagged };

          if (meta.year && typeof item.releaseDate === "string" && item.releaseDate.startsWith(meta.year)) {
            score += 25;
          }

          if (wantsHindi || isOriginalHindi) {
            if (isHindiTagged) score += 40;
          } else {
            if (isHindiTagged) score -= 35;
            else score += 20;
          }

          return { item, score, isHindiTagged };
        })
        .filter((x: any) => x.score >= 30)
        .sort((a: any, b: any) => b.score - a.score);

      const best = scored[0];
      if (!best?.item?.subjectId) return null;

      const subject = best.item;
      const se = type === "tv" ? season : 0;
      const ep = type === "tv" ? episode : 0;
      const detailReferer = `${MOVIEBOX_WEB_BASE}/movies/${subject.detailPath || ""}?id=${subject.subjectId}`;

      const fetchPlay = async (tok: string) => {
        const playUrl = `${MOVIEBOX_API_BASE}/wefeed-h5api-bff/subject/play?subjectId=${subject.subjectId}&se=${se}&ep=${ep}`;
        const r = await fetch(playUrl, {
          headers: buildHeaders(tok, detailReferer),
          signal: AbortSignal.timeout(7000),
        });
        if (!r.ok) return null;
        return r.json().catch(() => null);
      };

      let playJson = await fetchPlay(token);
      if (playJson?.data?.limited === true || !playJson?.data?.streams?.length) {
        // Retry once with a freshly minted token
        const fresh = await getMovieBoxToken(true);
        if (fresh) {
          token = fresh;
          playJson = await fetchPlay(token);
        }
      }

      const rawStreams: any[] = Array.isArray(playJson?.data?.streams)
        ? playJson.data.streams
        : [];
      if (rawStreams.length === 0) return null;

      const qualities: QualityVariant[] = rawStreams
        .filter((s) => typeof s.url === "string" && s.url.startsWith("http"))
        .map((s) => {
          const resNum = parseInt(String(s.resolutions || "720"), 10) || 720;
          return {
            quality: `${resNum}p`,
            resolution: `${resNum}p`,
            bandwidth:
              resNum >= 1080 ? 5000000 : resNum >= 720 ? 2800000 : resNum >= 480 ? 1400000 : 800000,
            url: s.url,
          };
        })
        .sort((a, b) => parseInt(b.resolution, 10) - parseInt(a.resolution, 10));

      if (qualities.length === 0) return null;

      const primary = qualities[0];
      const detectedHindi = best.isHindiTagged || isOriginalHindi;
      const audioLangInfo = detectedHindi
        ? { name: "Hindi", code: "HIN" }
        : resolveLanguageInfo(meta.origLang, meta.origLang);

      const result: StreamData = {
        success: true,
        title: meta.title,
        masterPlaylistUrl: primary.url,
        format: primary.url.includes(".m3u8") ? "hls" : "mp4",
        qualities,
        subtitles: [],
        audioTracks: [
          {
            label: audioLangInfo.name,
            lang: audioLangInfo.code,
            default: true,
          },
        ],
        provider: detectedHindi
          ? "MovieBox Direct HD (Hindi)"
          : "MovieBox Direct 1080p",
        referer: `${MOVIEBOX_WEB_BASE}/`,
      };

      movieBoxCache.set(cacheKey, {
        data: result,
        expiresAt: Date.now() + 20 * 60 * 1000,
      });

      return result;
    } catch (err) {
      console.warn("[MovieBox] Stream extraction warning:", err);
      return null;
    } finally {
      movieBoxInFlight.delete(cacheKey);
    }
  })();

  movieBoxInFlight.set(cacheKey, task);
  return task;
}

/**
 * Strategy 2: Real NetMirror Multi-Language Engine (Searches NetMirror by Title & resolves HLS M3U8 + Audio Dubs)
 */
async function extractNetMirrorEmbed(
  tmdbId: string,
  type: "movie" | "tv",
  season: number,
  episode: number,
  lang?: string,
): Promise<StreamData | null> {
  void lang;
  if (netMirrorCooldownUntil > Date.now()) {
    return null;
  }

  const cacheKey = `nm_${type}_${tmdbId}_${season}_${episode}`;
  const cached = netMirrorCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const inFlight = netMirrorInFlight.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }

  const task = (async (): Promise<StreamData | null> => {
    try {
      const netMirrorBase = await getActiveNetMirrorBase();
      const meta = await getTmdbMeta(tmdbId, type);
      const title = meta?.title || "";
      if (!title) return null;

      // Search NetMirror for the title
      const searchUrl = `${netMirrorBase}/search.php?s=${encodeURIComponent(title)}`;
      const searchRes = await fetchWithOptionalProxy(searchUrl, {
        headers: {
          "User-Agent": MOBILE_UA,
          Referer: `${netMirrorBase}/mobile/home?app=1`,
        },
        signal: AbortSignal.timeout(4500),
      });

      if (searchRes.status === 429) {
        netMirrorCooldownUntil = Date.now() + 15 * 60 * 1000;
        return null;
      }
      if (!searchRes.ok) return null;

      const searchData = await searchRes.json().catch(() => null);
      if (
        !searchData ||
        !Array.isArray(searchData.searchResult) ||
        searchData.searchResult.length === 0
      ) {
        return null;
      }

      // Match exact title (ignoring punctuation & case)
      const normTitle = title.toLowerCase().replace(/[^a-z0-9]/g, "");
      const match = searchData.searchResult.find((r: any) => {
        if (!r.t) return false;
        const normCandidate = r.t.toLowerCase().replace(/[^a-z0-9]/g, "");
        return normCandidate === normTitle;
      });

      if (!match || !match.id) {
        return null;
      }

      let targetNetId = match.id;
      if (type === "tv") {
        try {
          const authHeaders = {
            "User-Agent": BROWSER_UA,
            Cookie: `t_hash_p=${NETMIRROR_AUTH_TOKEN}`,
            Referer: `${netMirrorBase}/home`,
          };

          const postRes = await fetchWithOptionalProxy(
            `${netMirrorBase}/post.php?id=${match.id}`,
            {
              headers: authHeaders,
              signal: AbortSignal.timeout(4500),
            },
          );

          if (postRes.ok) {
            const postData = await postRes.json().catch(() => null);
            if (postData && Array.isArray(postData.season)) {
              const matchedSeason =
                postData.season.find((s: any) => String(s.s) === String(season)) ||
                postData.season[0];
              const seasonId = matchedSeason?.id;

              if (seasonId) {
                const epRes = await fetchWithOptionalProxy(
                  `${netMirrorBase}/episodes.php?s=${seasonId}`,
                  {
                    headers: authHeaders,
                    signal: AbortSignal.timeout(4500),
                  },
                );

                if (epRes.ok) {
                  const epData = await epRes.json().catch(() => null);
                  if (epData && Array.isArray(epData.episodes)) {
                    const matchedEp =
                      epData.episodes.find((e: any) => String(e.ep) === String(episode)) ||
                      epData.episodes[episode - 1];
                    if (matchedEp?.id) {
                      targetNetId = String(matchedEp.id);
                    }
                  }
                }
              }
            }
          }
        } catch (e) {
          console.warn("[NetMirror] TV episode resolution error:", e);
        }
      }

      // Fetch Playlist from NetMirror
      const plRes = await fetchWithOptionalProxy(
        `${netMirrorBase}/playlist.php?id=${targetNetId}`,
        {
          headers: {
            "User-Agent": BROWSER_UA,
            Cookie: `t_hash_p=${NETMIRROR_AUTH_TOKEN}`,
            Referer: `${netMirrorBase}/home`,
          },
          signal: AbortSignal.timeout(4500),
        },
      );

      if (plRes.status === 429) {
        netMirrorCooldownUntil = Date.now() + 15 * 60 * 1000;
        return null;
      }
      if (!plRes.ok) return null;

      const plData = await plRes.json().catch(() => null);
      if (
        !plData ||
        !Array.isArray(plData) ||
        !plData[0] ||
        !Array.isArray(plData[0].sources) ||
        plData[0].sources.length === 0
      ) {
        return null;
      }

      const primarySource =
        plData[0].sources.find((s: any) => s.label === "Full HD") ||
        plData[0].sources[0];
      if (!primarySource || !primarySource.file) return null;

      const masterPlaylistUrl = primarySource.file.startsWith("http")
        ? primarySource.file
        : `${netMirrorBase}${primarySource.file}`;

      // Fetch M3U8 manifest to discover genuine audio tracks & inspect child stream for anti-abuse bumper
      const manifestRes = await fetchWithOptionalProxy(masterPlaylistUrl, {
        headers: {
          "User-Agent": BROWSER_UA,
          Cookie: `t_hash_p=${NETMIRROR_AUTH_TOKEN}`,
          Referer: `${netMirrorBase}/home`,
        },
        signal: AbortSignal.timeout(4500),
      });

      if (manifestRes.status === 429) {
        netMirrorCooldownUntil = Date.now() + 15 * 60 * 1000;
        return null;
      }
      if (!manifestRes.ok) return null;

      const manifestText = await manifestRes.text();
      if (!manifestText.includes("#EXTM3U")) return null;
      const lines = manifestText.split("\n");

      let firstStreamUrl = "";
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes("#EXT-X-STREAM-INF")) {
          firstStreamUrl = lines[i + 1]?.trim() || "";
          break;
        }
      }

      let isAbuseVideo = Boolean(
        masterPlaylistUrl.includes("in=unknown") ||
          (firstStreamUrl && firstStreamUrl.includes("220884")),
      );

      if (!isAbuseVideo && firstStreamUrl) {
        const fullChildUrl = firstStreamUrl.startsWith("http")
          ? firstStreamUrl
          : new URL(firstStreamUrl, masterPlaylistUrl).href;
        try {
          const childRes = await fetchWithOptionalProxy(fullChildUrl, {
            headers: {
              "User-Agent": BROWSER_UA,
              Cookie: `t_hash_p=${NETMIRROR_AUTH_TOKEN}`,
              Referer: `${netMirrorBase}/home`,
            },
            signal: AbortSignal.timeout(4000),
          });

          if (childRes.ok) {
            const childText = await childRes.text();
            let totalDur = 0;
            let segCount = 0;
            for (const cl of childText.split("\n")) {
              if (cl.startsWith("#EXTINF:")) {
                totalDur += parseFloat(cl.split(":")[1]) || 0;
                segCount++;
              }
            }

            const isAbuseBumper =
              (segCount > 0 && Math.abs(totalDur - 599.73) < 20) ||
              (segCount > 0 && segCount <= 65 && totalDur >= 590 && totalDur <= 610) ||
              firstStreamUrl.includes("220884");

            if (isAbuseBumper) {
              isAbuseVideo = true;
            }
          }
        } catch {}
      }

      const audioTracks: AudioTrack[] = [];
      const subtitles: SubtitleTrack[] = [];

      for (const line of lines) {
        if (line.includes("TYPE=AUDIO")) {
          const rawLang =
            line.match(/LANGUAGE=["']?([^"',\s]+)["']?/i)?.[1] || "und";
          const rawLabel = line.match(/NAME=["']([^"']+)["']/i)?.[1] || "Audio";
          const uri = line.match(/URI=["']([^"']+)["']/i)?.[1];
          const info = resolveLanguageInfo(rawLang, rawLabel);
          if (info.code === "UND" || info.name.toLowerCase() === "unknown") continue;

          let cleanUri = uri;
          if (cleanUri) {
            cleanUri = cleanUri.replace(/nm-cdn([0-9]+)\.top/g, "freecdn$1.top");
            if (cleanUri.startsWith("https:///")) {
              cleanUri = cleanUri.replace("https:///", `${netMirrorBase}/`);
            }
          }

          audioTracks.push({
            label: info.name,
            lang: info.code,
            default: line.includes("DEFAULT=YES"),
            url: cleanUri,
          });
        }
      }

      const streamResult: StreamData = {
        success: true,
        title,
        masterPlaylistUrl,
        format: "hls",
        isAbuseVideo,
        qualities: [
          {
            quality: "1080p",
            resolution: "1080p",
            bandwidth: 4500000,
            url: masterPlaylistUrl,
          },
          {
            quality: "720p",
            resolution: "720p",
            bandwidth: 2500000,
            url: masterPlaylistUrl,
          },
        ],
        subtitles,
        audioTracks,
        provider: "NetMirror Multi-Audio HD",
        referer: `${netMirrorBase}/`,
      };

      netMirrorCache.set(cacheKey, {
        data: streamResult,
        expiresAt: Date.now() + 2 * 60 * 60 * 1000,
      });

      return streamResult;
    } catch (error) {
      console.warn("[NetMirror] Stream extraction warning:", error);
      return null;
    } finally {
      netMirrorInFlight.delete(cacheKey);
    }
  })();

  netMirrorInFlight.set(cacheKey, task);
  return task;
}

/**
 * Strategy 3: VixSrc Direct HLS Extractor
 * Respects window.canPlayFHD to avoid 403 Forbidden on &h=1 and uses clean Referer headers.
 */
async function extractVixSrcHLS(
  tmdbId: string,
  type: "movie" | "tv",
  season: number,
  episode: number,
  lang?: string,
): Promise<StreamData | null> {
  const vixCacheKey = `vix_${type}_${tmdbId}_${season}_${episode}_${lang || "all"}`;
  const cached = vixSrcCache.get(vixCacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const inFlight = vixSrcInFlight.get(vixCacheKey);
  if (inFlight) return inFlight;

  const task = (async (): Promise<StreamData | null> => {
    try {
      const langParam = lang
        ? `?lang=${encodeURIComponent(lang.toLowerCase().slice(0, 2))}`
        : "";
      let apiUrl =
        type === "movie"
          ? `${VIXSRC_BASE}/api/movie/${tmdbId}${langParam}`
          : `${VIXSRC_BASE}/api/tv/${tmdbId}/${season}/${episode}${langParam}`;

      let apiRes = await fetchWithOptionalProxy(apiUrl, {
        headers: VIXSRC_HEADERS,
        signal: AbortSignal.timeout(5000),
      });

      let apiData = apiRes.ok ? await apiRes.json().catch(() => null) : null;

      if ((!apiData || !apiData.src) && lang) {
        apiUrl =
          type === "movie"
            ? `${VIXSRC_BASE}/api/movie/${tmdbId}`
            : `${VIXSRC_BASE}/api/tv/${tmdbId}/${season}/${episode}`;
        apiRes = await fetchWithOptionalProxy(apiUrl, {
          headers: VIXSRC_HEADERS,
          signal: AbortSignal.timeout(5000),
        });
        apiData = apiRes.ok ? await apiRes.json().catch(() => null) : null;
      }

      if (!apiData || !apiData.src) return null;

      const embedUrl = `${VIXSRC_BASE}${apiData.src}`;
      const embedRes = await fetchWithOptionalProxy(embedUrl, {
        headers: {
          "User-Agent": BROWSER_UA,
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          Referer: `${VIXSRC_BASE}/`,
        },
        signal: AbortSignal.timeout(5000),
      });

      if (!embedRes.ok) return null;
      const html = await embedRes.text();

      const tokenMatch = html.match(/token["']\s*:\s*["']([^"']+)/);
      const expiresMatch = html.match(/expires["']\s*:\s*["']([^"']+)/);
      const playlistMatch = html.match(/url\s*:\s*["']([^"']+)/);
      const canPlayFHD = /canPlayFHD\s*=\s*true/i.test(html);

      const token = tokenMatch?.[1];
      const expires = expiresMatch?.[1];
      const playlistUrl = playlistMatch?.[1];

      if (!token || !expires || !playlistUrl) return null;

      const sep = playlistUrl.includes("?") ? "&" : "?";
      const basePlaylistUrl = `${playlistUrl}${sep}token=${token}&expires=${expires}`;
      let masterPlaylistUrl = canPlayFHD ? `${basePlaylistUrl}&h=1` : basePlaylistUrl;

      const playlistHeaders = {
        "User-Agent": BROWSER_UA,
        Accept: "*/*",
        "Accept-Language": "en-US,en;q=0.9",
        Referer: `${VIXSRC_BASE}/`,
      };

      let playlistRes = await fetchWithOptionalProxy(masterPlaylistUrl, {
        headers: playlistHeaders,
        signal: AbortSignal.timeout(5000),
      });

      // Automatic fallback if FHD (&h=1) is rejected with 403
      if (!playlistRes.ok && masterPlaylistUrl.includes("&h=1")) {
        masterPlaylistUrl = basePlaylistUrl;
        playlistRes = await fetchWithOptionalProxy(masterPlaylistUrl, {
          headers: playlistHeaders,
          signal: AbortSignal.timeout(5000),
        });
      }

      if (!playlistRes.ok) return null;
      const manifestText = await playlistRes.text();
      if (!manifestText.includes("#EXTM3U")) return null;

      const subtitles: SubtitleTrack[] = [];
      const audioTracks: AudioTrack[] = [];
      const qualities: QualityVariant[] = [];

      const lines = manifestText.split("\n");

      for (const line of lines) {
        if (line.includes("TYPE=AUDIO")) {
          const rawLang =
            line.match(/LANGUAGE=["']?([^"',\s]+)["']?/i)?.[1] || "und";
          const rawLabel = line.match(/NAME=["']([^"']+)["']/i)?.[1] || "Audio";
          const isDefault = line.includes("DEFAULT=YES");
          const uri = line.match(/URI=["']([^"']+)["']/i)?.[1];
          const info = resolveLanguageInfo(rawLang, rawLabel);
          if (info.code === "UND" || info.name.toLowerCase() === "unknown") continue;
          audioTracks.push({
            label: info.name,
            lang: info.code,
            default: isDefault,
            url: uri,
          });
        }

        if (line.includes("TYPE=SUBTITLES")) {
          const rawLang =
            line.match(/LANGUAGE=["']?([^"',\s]+)["']?/i)?.[1] || "en";
          const rawLabel =
            line.match(/NAME=["']([^"']+)["']/i)?.[1] || "Subtitles";
          const uri = line.match(/URI=["']([^"']+)["']/i)?.[1];
          const info = resolveLanguageInfo(rawLang, rawLabel);
          if (uri) {
            subtitles.push({
              label: rawLabel || info.name,
              lang: info.code,
              url: uri,
              format: uri.includes("/playlist") || uri.includes(".m3u8") ? "hls" : "vtt",
            });
          }
        }
      }

      const variantRegex =
        /#EXT-X-STREAM-INF:[^\n]*BANDWIDTH=(\d+)[^\n]*(?:RESOLUTION=\d+x(\d+))?[^\n]*\n([^\n]+)/g;
      let match;
      while ((match = variantRegex.exec(manifestText)) !== null) {
        const bandwidth = parseInt(match[1], 10);
        const res = match[2] ? `${match[2]}p` : "Auto";
        const variantUrl = match[3].trim();
        qualities.push({
          quality: res,
          resolution: match[2] || "Auto",
          bandwidth,
          url: variantUrl,
        });
      }

      const result: StreamData = {
        success: true,
        masterPlaylistUrl,
        format: "hls",
        qualities,
        subtitles,
        audioTracks,
        provider: "CineStream Cloud Direct (VixSrc)",
        referer: `${VIXSRC_BASE}/`,
      };

      vixSrcCache.set(vixCacheKey, {
        data: result,
        expiresAt: Date.now() + 30 * 60 * 1000,
      });

      return result;
    } catch {
      return null;
    } finally {
      vixSrcInFlight.delete(vixCacheKey);
    }
  })();

  vixSrcInFlight.set(vixCacheKey, task);
  return task;
}

export interface ServerLanguageItem {
  id: string;
  name: string;
  code: string;
  serverId: string;
  serverName: string;
  serverBadge: string;
  provider: string;
  isDefault?: boolean;
}

const languagesCache = new Map<
  string,
  { data: ServerLanguageItem[]; expiresAt: number }
>();

/**
 * Multi-Server Parallel Prober & Language Aggregator
 * Probes streaming servers in parallel to discover all genuine audio dubs available across servers
 */
export async function probeAllServerLanguages(
  tmdbId: string,
  type: "movie" | "tv" = "movie",
  season = 1,
  episode = 1,
  origLang = "en",
): Promise<ServerLanguageItem[]> {
  const cacheKey = `langs_${type}_${tmdbId}_${season}_${episode}_${origLang}`;
  const cached = languagesCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const probeTasks = [
    extractVixSrcHLS(tmdbId, type, season, episode),
    netMirrorCooldownUntil > Date.now()
      ? Promise.resolve(null)
      : extractNetMirrorEmbed(tmdbId, type, season, episode),
    extractMovieBoxStream(tmdbId, type, season, episode, "Hindi"),
  ] as const;

  const [vixRes, netMirrorRes, movieBoxHinRes] = await Promise.allSettled(probeTasks);

  const aggregated: ServerLanguageItem[] = [];
  const seenKeys = new Set<string>();

  const addTrack = (item: ServerLanguageItem) => {
    if (!item.name || item.name.toLowerCase() === "unknown" || item.code === "UND") return;
    const key = `${item.name}`.toLowerCase();
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      aggregated.push(item);
    }
  };

  const defaultOrigInfo = resolveLanguageInfo(origLang, origLang);

  // 1. Primary: VixSrc Genuine Audio Tracks (Server 1)
  if (
    vixRes.status === "fulfilled" &&
    vixRes.value &&
    vixRes.value.masterPlaylistUrl &&
    vixRes.value.audioTracks.length > 0
  ) {
    for (const track of vixRes.value.audioTracks) {
      const info = resolveLanguageInfo(track.lang, track.label);
      addTrack({
        id: `s1_${info.code}_${aggregated.length}`,
        name: info.name,
        code: info.code,
        serverId: "server1",
        serverName: "Server 1 (CineStream Direct HD)",
        serverBadge: "Direct HLS",
        provider: "CineStream Cloud Direct (VixSrc)",
        isDefault: false,
      });
    }
  }

  // 2. Secondary: NetMirror Genuine Audio Tracks (Fused into Server 1 Direct HLS)
  if (
    netMirrorRes.status === "fulfilled" &&
    netMirrorRes.value &&
    netMirrorRes.value.audioTracks &&
    netMirrorRes.value.audioTracks.length > 0
  ) {
    for (const track of netMirrorRes.value.audioTracks) {
      const info = resolveLanguageInfo(track.lang, track.label);
      if (info.code === "UND" || info.name.toLowerCase() === "unknown") continue;
      addTrack({
        id: `nm_${info.code}_${aggregated.length}`,
        name: info.name,
        code: info.code,
        serverId: "server1",
        serverName: "Server 1 (CineStream Direct HD)",
        serverBadge: info.code === "HIN" ? "Hindi Dubbed HD" : "Multi-Audio HD",
        provider: "NetMirror Audio Fusion",
        isDefault: false,
      });
    }
  }

  // 3. MovieBox Hindi Dubbed Track (Server 2)
  if (
    movieBoxHinRes.status === "fulfilled" &&
    movieBoxHinRes.value &&
    movieBoxHinRes.value.audioTracks.some((t) => t.lang.toUpperCase() === "HIN")
  ) {
    addTrack({
      id: `mb_hin_${aggregated.length}`,
      name: "Hindi",
      code: "HIN",
      serverId: "server2",
      serverName: "Server 2 (MovieBox Direct 1080p)",
      serverBadge: "Hindi Dubbed",
      provider: "MovieBox Direct HD",
      isDefault: false,
    });
  }

  // Genuine Original Hindi audio handling (e.g. Bollywood/Indian content)
  const isOriginalHindi = origLang === "hi" || origLang === "hin";
  if (isOriginalHindi && !seenKeys.has("hindi")) {
    addTrack({
      id: "orig_hin_def",
      name: "Hindi",
      code: "HIN",
      serverId: "server2",
      serverName: "Server 2 (MovieBox Direct 1080p)",
      serverBadge: "Original Audio",
      provider: "MovieBox Direct HD",
      isDefault: true,
    });
  }

  // Always ensure English audio option is available
  if (!seenKeys.has("english")) {
    addTrack({
      id: "s1_eng_def",
      name: "English",
      code: "ENG",
      serverId: "server1",
      serverName: "Server 1 (CineStream Direct HD)",
      serverBadge: "Direct HD",
      provider: "CineStream Cloud Direct",
      isDefault: !isOriginalHindi,
    });
  }

  // If original language is different from English and Hindi, ensure it's also present
  if (
    defaultOrigInfo.name &&
    defaultOrigInfo.name.toLowerCase() !== "english" &&
    defaultOrigInfo.name.toLowerCase() !== "hindi" &&
    !seenKeys.has(defaultOrigInfo.name.toLowerCase())
  ) {
    addTrack({
      id: `s1_orig_${defaultOrigInfo.code}`,
      name: defaultOrigInfo.name,
      code: defaultOrigInfo.code,
      serverId: "server1",
      serverName: "Server 1 (CineStream Direct HD)",
      serverBadge: "Original Audio",
      provider: "CineStream Cloud Direct",
      isDefault: true,
    });
  }

  let hasDefaultSet = false;
  for (const item of aggregated) {
    if (isOriginalHindi && item.code === "HIN") {
      item.isDefault = true;
      hasDefaultSet = true;
    } else if (!isOriginalHindi && item.code === "ENG") {
      item.isDefault = true;
      hasDefaultSet = true;
    } else {
      item.isDefault = false;
    }
  }
  if (!hasDefaultSet && aggregated.length > 0) {
    aggregated[0].isDefault = true;
  }

  aggregated.sort((a, b) => {
    const aEng = a.name.toLowerCase().startsWith("english");
    const bEng = b.name.toLowerCase().startsWith("english");
    if (aEng && !bEng) return -1;
    if (!aEng && bEng) return 1;
    return a.name.localeCompare(b.name);
  });

  languagesCache.set(cacheKey, {
    data: aggregated,
    expiresAt: Date.now() + 60 * 60 * 1000,
  });

  return aggregated;
}

const availableServersCache = new Map<
  string,
  { data: ServerOption[]; expiresAt: number }
>();

/**
 * Smart Multi-Server Availability Prober
 * Verifies which direct and cloud servers are reachable for a specific title.
 */
export async function probeAvailableServers(
  tmdbId: string,
  type: "movie" | "tv" = "movie",
  season = 1,
  episode = 1,
): Promise<ServerOption[]> {
  const cacheKey = `avail_servers_${type}_${tmdbId}_${season}_${episode}`;
  const cached = availableServersCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const cleanId = tmdbId.split("-")[0];

  const [vixRes, mbRes, vidlinkRes, vidfastRes, multiembedRes] =
    await Promise.allSettled([
      extractVixSrcHLS(cleanId, type, season, episode),
      extractMovieBoxStream(cleanId, type, season, episode),
      fetch(
        type === "movie"
          ? `https://vidlink.pro/movie/${cleanId}`
          : `https://vidlink.pro/tv/${cleanId}/${season}/${episode}`,
        {
          method: "HEAD",
          headers: { "User-Agent": BROWSER_UA },
          signal: AbortSignal.timeout(2500),
        },
      ),
      fetch(
        type === "movie"
          ? `https://vidfast.pro/movie/${cleanId}`
          : `https://vidfast.pro/tv/${cleanId}/${season}/${episode}`,
        {
          method: "HEAD",
          headers: { "User-Agent": BROWSER_UA },
          signal: AbortSignal.timeout(2500),
        },
      ),
      fetch(
        type === "movie"
          ? `https://multiembed.mov/?video_id=${cleanId}&tmdb=1`
          : `https://multiembed.mov/?video_id=${cleanId}&tmdb=1&s=${season}&e=${episode}`,
        {
          method: "HEAD",
          headers: { "User-Agent": BROWSER_UA },
          signal: AbortSignal.timeout(2500),
        },
      ),
    ]);

  const vixData = vixRes.status === "fulfilled" ? vixRes.value : null;
  const mbData = mbRes.status === "fulfilled" ? mbRes.value : null;
  const isVidlinkOk =
    vidlinkRes.status === "fulfilled" && vidlinkRes.value.status < 500;
  const isVidfastOk =
    vidfastRes.status === "fulfilled" && vidfastRes.value.status < 500;
  const isMultiembedOk =
    multiembedRes.status === "fulfilled" && multiembedRes.value.status < 500;

  const validServers: ServerOption[] = [];

  // Server 1: Direct VixSrc HLS (with NetMirror audio fusion), or MovieBox/VidLink fallback
  validServers.push({
    id: "server1",
    name: "Server 1 (CineStream Direct HD)",
    badge: vixData?.masterPlaylistUrl
      ? "Direct HLS"
      : mbData?.masterPlaylistUrl
      ? "Direct 1080p"
      : "Cloud HD",
    description: "Ad-free direct stream with multi-audio & subtitles",
  });

  // Server 2: MovieBox Direct 1080p MP4 (always listed; uses VidSrc.su embed if MovieBox lacks title)
  validServers.push({
    id: "server2",
    name: mbData?.masterPlaylistUrl
      ? "Server 2 (MovieBox Direct 1080p)"
      : "Server 2 (VidSrc Cloud HD)",
    badge: mbData?.masterPlaylistUrl
      ? mbData.qualities[0]?.quality || "1080p MP4"
      : "Fast HD",
    description: mbData?.masterPlaylistUrl
      ? "Direct 1080p MP4 stream with Hindi & English audio"
      : "Fast modern HTML5 cloud stream",
  });

  // Server 3: VidLink Cloud HD
  if (isVidlinkOk) {
    validServers.push({
      id: "server3",
      name: "Server 3 (VidLink Cloud HD)",
      badge: "Cloud HD",
      description: "Clean modern cloud player with multi-subtitles",
    });
  }

  // Server 4: VidFast Cloud HD
  if (isVidfastOk) {
    validServers.push({
      id: "server4",
      name: "Server 4 (VidFast Cloud HD)",
      badge: "Fast HD",
      description: "High-speed cloud backup stream",
    });
  }

  // Server 5: MultiEmbed VIP Backup
  if (isMultiembedOk) {
    validServers.push({
      id: "server5",
      name: "Server 5 (MultiEmbed VIP)",
      badge: "VIP Backup",
      description: "Global cloud stream backup",
    });
  }

  const finalServers =
    validServers.length > 0 ? validServers : [AVAILABLE_SERVERS[0], AVAILABLE_SERVERS[1]];

  availableServersCache.set(cacheKey, {
    data: finalServers,
    expiresAt: Date.now() + 30 * 60 * 1000,
  });

  return finalServers;
}

export async function extractDirectStream(
  tmdbId: string,
  type: "movie" | "tv" = "movie",
  season = 1,
  episode = 1,
  lang?: string,
  serverId?: string,
): Promise<StreamData | null> {
  // Handle explicit cloud embed server requests (Server 3, Server 4, Server 5) immediately
  if (serverId === "server3" || serverId === "server4" || serverId === "server5") {
    return null;
  }

  const cacheKey = `${type}_${tmdbId}_${season}_${episode}_${lang || "default"}_${serverId || "auto"}`;
  const cached = streamCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data;
  }

  const wantsHindi = Boolean(
    lang && (lang.toLowerCase().includes("hin") || lang.toLowerCase() === "hi"),
  );

  // Explicit Server 2 request: prioritize MovieBox Direct 1080p MP4 (then NetMirror if non-bumper)
  if (serverId === "server2" || serverId === "moviebox") {
    const mbData = await extractMovieBoxStream(tmdbId, type, season, episode, lang);
    if (mbData) {
      streamCache.set(cacheKey, {
        data: mbData,
        expiresAt: Date.now() + 25 * 60 * 1000,
      });
      return mbData;
    }
    const netData = await extractNetMirrorEmbed(tmdbId, type, season, episode, lang);
    if (netData && !netData.isAbuseVideo) {
      streamCache.set(cacheKey, {
        data: netData,
        expiresAt: Date.now() + 30 * 60 * 1000,
      });
      return netData;
    }
    return null;
  }

  // Server 1 / Auto: probe VixSrc + NetMirror (+ MovieBox in parallel for instant fallback)
  const [vixRes, netMirrorRes, mbRes] = await Promise.allSettled([
    extractVixSrcHLS(tmdbId, type, season, episode, lang),
    netMirrorCooldownUntil > Date.now()
      ? Promise.resolve(null)
      : extractNetMirrorEmbed(tmdbId, type, season, episode, lang),
    extractMovieBoxStream(tmdbId, type, season, episode, lang),
  ]);

  const vixData = vixRes.status === "fulfilled" ? vixRes.value : null;
  const netData = netMirrorRes.status === "fulfilled" ? netMirrorRes.value : null;
  const mbData = mbRes.status === "fulfilled" ? mbRes.value : null;

  // Extract extra genuine audio tracks from NetMirror (especially Hindi) not already present in VixSrc
  const extraAudioList: ExtraAudioTrack[] = [];
  if (netData && netData.audioTracks && netData.audioTracks.length > 0) {
    for (const nTrack of netData.audioTracks) {
      if (!nTrack.url) continue;
      if (nTrack.lang.toUpperCase() === "UND" || nTrack.label.toLowerCase() === "unknown") continue;
      const isAlreadyInVix = vixData?.audioTracks.some(
        (vt) =>
          vt.label.toLowerCase() === nTrack.label.toLowerCase() ||
          vt.lang.toLowerCase() === nTrack.lang.toLowerCase(),
      );
      if (isAlreadyInVix) continue;

      const alreadyHas = extraAudioList.some(
        (ea) =>
          ea.label.toLowerCase() === nTrack.label.toLowerCase() ||
          ea.lang === nTrack.lang.toLowerCase(),
      );
      if (!alreadyHas) {
        extraAudioList.push({
          label: nTrack.label,
          lang: nTrack.lang.toLowerCase(),
          url: nTrack.url,
          referer: netData.referer,
        });
      }
    }
  }

  const hasNetMirrorHindi = extraAudioList.some(
    (ea) => ea.lang === "hin" || ea.label.toLowerCase().includes("hindi"),
  );
  const isNetMirrorBumper = Boolean(netData?.isAbuseVideo);

  let chosenStream: StreamData | null = null;

  // If user specifically wants Hindi:
  // 1. Clean NetMirror full video (if not bumper)
  // 2. VixSrc HLS fused with NetMirror Hindi audio track
  // 3. MovieBox Hindi Dubbed 1080p MP4
  // 4. VixSrc HLS or MovieBox default
  if (wantsHindi) {
    if (netData && !isNetMirrorBumper) {
      chosenStream = { ...netData, audioTracks: [...netData.audioTracks] };
    } else if (vixData && hasNetMirrorHindi) {
      chosenStream = { ...vixData, audioTracks: [...vixData.audioTracks] };
    } else if (
      mbData &&
      mbData.audioTracks.some((t) => t.lang.toUpperCase() === "HIN")
    ) {
      chosenStream = { ...mbData, audioTracks: [...mbData.audioTracks] };
    } else if (vixData) {
      chosenStream = { ...vixData, audioTracks: [...vixData.audioTracks] };
    } else if (mbData) {
      chosenStream = { ...mbData, audioTracks: [...mbData.audioTracks] };
    }
  } else {
    // Standard Server 1: VixSrc Direct HLS -> MovieBox Direct 1080p MP4 -> clean NetMirror
    if (vixData) {
      chosenStream = { ...vixData, audioTracks: [...vixData.audioTracks] };
    } else if (mbData) {
      chosenStream = { ...mbData, audioTracks: [...mbData.audioTracks] };
    } else if (netData && !isNetMirrorBumper) {
      chosenStream = { ...netData, audioTracks: [...netData.audioTracks] };
    }
  }

  if (chosenStream) {
    // Fuse NetMirror extra audio dubs (e.g. Hindi) into VixSrc HLS streams
    if (
      extraAudioList.length > 0 &&
      chosenStream.format !== "mp4" &&
      (chosenStream.masterPlaylistUrl.includes("vixsrc") ||
        chosenStream.provider.includes("CineStream") ||
        isNetMirrorBumper)
    ) {
      chosenStream.extraAudio = extraAudioList;

      const existingLangs = new Set(
        chosenStream.audioTracks.map((t) => t.label.toLowerCase()),
      );

      for (const ea of extraAudioList) {
        if (ea.lang.toUpperCase() === "UND" || ea.label.toLowerCase() === "unknown") continue;
        if (!existingLangs.has(ea.label.toLowerCase())) {
          existingLangs.add(ea.label.toLowerCase());
          const isThisHindi =
            ea.label.toLowerCase() === "hindi" || ea.lang === "hin";
          chosenStream.audioTracks.push({
            label: ea.label,
            lang: ea.lang.toUpperCase(),
            url: ea.url,
            default: wantsHindi && isThisHindi,
          });
        }
      }
    }

    // Ensure audio track defaults reflect user's request
    if (wantsHindi) {
      for (const track of chosenStream.audioTracks) {
        const isThisHindi =
          track.label.toLowerCase() === "hindi" ||
          track.lang.toUpperCase() === "HIN";
        track.default = isThisHindi;
      }
    }

    streamCache.set(cacheKey, {
      data: chosenStream,
      expiresAt: Date.now() + 25 * 60 * 1000,
    });
    return chosenStream;
  }

  return null;
}

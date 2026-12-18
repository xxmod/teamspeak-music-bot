import axios, { type AxiosInstance, type AxiosRequestConfig } from "axios";
import type { BotConfig, SpotifyConfig } from "../../data/config.js";
import type { Logger } from "../../logger.js";
import { createHttpProxyAgent, sanitizeProxyUrl } from "../applemusic/http.js";
import { resolveSpotifyBackendKind } from "./backend-select.js";
import { isGoLibrespotPresent, isLibrespotPresent } from "./binary.js";
import type { SpotifyWebApi } from "./webapi.js";

export type SpotifyResourceType = "playlist" | "album" | "track";

export interface SpotifyLinkRef {
  type: SpotifyResourceType;
  id: string;
  url: string;
}

export interface SpotifyParsedTrack {
  id: string;
  name: string;
  artist: string;
  album: string;
  /** Duration in seconds (0 if unknown). */
  duration: number;
  coverUrl: string;
  isrc?: string;
}

export interface SpotifyParsedResource {
  type: SpotifyResourceType;
  id: string;
  url: string;
  name: string;
  description: string;
  coverUrl: string;
  songCount: number;
  tracks: SpotifyParsedTrack[];
  source: "webapi" | "embed";
  /** True when the embed endpoint hit its 100-track cap or server total exceeds returned tracks. */
  truncated?: boolean;
}

export type SpotifyParseErrorCode =
  | "INVALID_URL"
  | "SHORT_LINK_FAILED"
  | "NOT_FOUND"
  | "NETWORK_ERROR"
  | "PARSE_FAILED";

export class SpotifyParseError extends Error {
  readonly statusCode: number;
  readonly code: SpotifyParseErrorCode;

  constructor(message: string, statusCode = 502, code: SpotifyParseErrorCode = "PARSE_FAILED") {
    super(message);
    this.name = "SpotifyParseError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

const ALLOWED_SPOTIFY_HOSTS = new Set([
  "open.spotify.com",
  "play.spotify.com",
]);

const ALLOWED_SHORT_LINK_HOSTS = new Set([
  "spotify.link",
  "spoti.fi",
  "spotify.app.link",
  "open.spotify.com",
  "play.spotify.com",
  "spotify.com",
]);

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const EMBED_MAX_TRACKS = 100;

/** Drop TeamSpeak [URL]...[/URL] BBCode wrappers around pasted links. */
function stripUrlBBCode(text: string): string {
  return text.replace(/\[\/?url(?:=[^\]]*)?\]/gi, " ");
}

function stripTrailingPunctuation(url: string): string {
  return url.replace(/[.,;!?)\]}>》】）"'`。，！？；：]+$/u, "");
}

function normalizeSpotifyId(raw: string): string | null {
  const trimmed = raw.trim();
  return /^[0-9A-Za-z]{16,32}$/.test(trimmed) ? trimmed : null;
}

/**
 * Parse a direct Spotify URL or URI into a structured reference.
 *
 * Supported forms:
 * - https://open.spotify.com/{playlist|album|track}/{id}
 * - https://open.spotify.com/intl-xx/{playlist|album|track}/{id}
 * - https://open.spotify.com/embed/{playlist|album|track}/{id}
 * - https://open.spotify.com/user/{username}/playlist/{id}
 * - https://play.spotify.com/...
 * - spotify:{playlist|album|track}:{id}
 * - spotify:user:{username}:playlist:{id}
 * (Also handles TeamSpeak [URL] BBCode and share-text wrappers.)
 */
export function parseSpotifyUrl(raw: string): SpotifyLinkRef | null {
  const cleaned = stripUrlBBCode(raw ?? "").trim();
  if (!cleaned) return null;

  // 1) HTTP/HTTPS URL
  const urlMatch = /https?:\/\/(?:open|play)\.spotify\.com\/[^\s<>"'\]]+/i.exec(cleaned);
  if (urlMatch) {
    const candidate = stripTrailingPunctuation(urlMatch[0]);
    try {
      const parsed = new URL(candidate);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        ALLOWED_SPOTIFY_HOSTS.has(parsed.hostname.toLowerCase())
      ) {
        const segments = parsed.pathname
          .split("/")
          .map((s) => s.trim())
          .filter(Boolean);

        // Strip optional locale prefix (e.g. intl-zh, intl-ja, intl-es) and embed prefix
        let idx = 0;
        if (idx < segments.length && /^intl-[a-z-]+$/i.test(segments[idx])) idx++;
        if (idx < segments.length && segments[idx].toLowerCase() === "embed") idx++;
        // Legacy user playlist format: /user/{username}/playlist/{id}
        if (
          idx + 2 < segments.length &&
          segments[idx].toLowerCase() === "user" &&
          segments[idx + 2].toLowerCase() === "playlist"
        ) {
          idx += 2;
        }

        const kind = segments[idx]?.toLowerCase();
        const rawId = segments[idx + 1] ?? "";
        if (kind === "playlist" || kind === "album" || kind === "track") {
          const id = normalizeSpotifyId(rawId);
          if (id) {
            return {
              type: kind,
              id,
              url: `https://open.spotify.com/${kind}/${id}`,
            };
          }
        }
      }
    } catch {
      // fall through to URI check
    }
  }

  // 2) Spotify URI: spotify:(user:[^:]+:)?(playlist|album|track):{id}
  const uriMatch =
    /\bspotify:(?:user:[^:\s]+:)?(playlist|album|track):([0-9A-Za-z]{16,32})\b/i.exec(cleaned);
  if (uriMatch) {
    const type = uriMatch[1].toLowerCase() as SpotifyResourceType;
    const id = uriMatch[2];
    return {
      type,
      id,
      url: `https://open.spotify.com/${type}/${id}`,
    };
  }

  return null;
}

/**
 * Find a Spotify mobile/share short link (`spotify.link/...` or `spoti.fi/...`).
 */
export function findSpotifyShortLink(raw: string): string | null {
  const cleaned = stripUrlBBCode(raw ?? "").trim();
  if (!cleaned) return null;
  const m = /https?:\/\/(?:spotify\.link|spoti\.fi)\/[0-9A-Za-z_-]+/i.exec(cleaned);
  return m ? stripTrailingPunctuation(m[0]) : null;
}

/**
 * Quick check whether user input contains a Spotify direct URL, URI, or share short link.
 */
export function isSpotifyInput(raw: string): boolean {
  return Boolean(parseSpotifyUrl(raw) || findSpotifyShortLink(raw));
}

function isAllowedShortRedirectHost(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    return ALLOWED_SHORT_LINK_HOSTS.has(host) || host.endsWith(".spotify.com");
  } catch {
    return false;
  }
}

function stripHtml(text: string): string {
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function pickBestImage(images: unknown): string {
  if (!Array.isArray(images) || images.length === 0) return "";
  let bestUrl = "";
  let bestArea = -1;
  for (const img of images) {
    const url = typeof (img as any)?.url === "string" ? (img as any).url.trim() : "";
    if (!url) continue;
    const w = Number((img as any)?.maxWidth ?? (img as any)?.width ?? 0);
    const h = Number((img as any)?.maxHeight ?? (img as any)?.height ?? w);
    const area = Number.isFinite(w) && Number.isFinite(h) ? w * h : 0;
    if (area > bestArea || !bestUrl) {
      bestArea = area;
      bestUrl = url;
    }
  }
  return bestUrl;
}

function extractTrackIdFromUri(uri: unknown): string {
  if (typeof uri !== "string") return "";
  const m = /spotify:track:([0-9A-Za-z]{16,32})/i.exec(uri);
  return m ? m[1] : "";
}

function normalizeArtistSubtitle(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
}

function extractMetaContent(html: string, property: string): string {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`, "i"),
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m?.[1]) return stripHtml(m[1]);
  }
  return "";
}

/**
 * Parse a Spotify Embed HTML page (`https://open.spotify.com/embed/{type}/{id}`)
 * by extracting `<script id="__NEXT_DATA__">`.
 */
export function parseSpotifyEmbedHtml(
  html: string,
  ref: SpotifyLinkRef,
): SpotifyParsedResource | null {
  if (typeof html !== "string" || !html) return null;

  const nextDataMatch =
    /<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);

  if (nextDataMatch?.[1]) {
    try {
      const payload = JSON.parse(nextDataMatch[1]);
      const entity = payload?.props?.pageProps?.state?.data?.entity;
      if (entity && typeof entity === "object") {
        const entityType = String(entity.type ?? ref.type).toLowerCase();
        const coverUrl =
          pickBestImage(entity.coverArt?.sources) ||
          pickBestImage(entity.visualIdentity?.image) ||
          extractMetaContent(html, "og:image");

        if (ref.type === "track" || entityType === "track") {
          const name = String(entity.name ?? entity.title ?? "").trim();
          const artists = Array.isArray(entity.artists)
            ? entity.artists.map((a: any) => a?.name).filter(Boolean).join(", ")
            : normalizeArtistSubtitle(entity.subtitle);
          const duration = Math.round(Number(entity.duration ?? 0) / 1000);
          const album =
            typeof entity.album?.name === "string"
              ? entity.album.name.trim()
              : "";
          const id = extractTrackIdFromUri(entity.uri) || ref.id;
          if (!name) return null;

          const track: SpotifyParsedTrack = {
            id,
            name,
            artist: artists,
            album,
            duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
            coverUrl,
          };
          return {
            type: "track",
            id: ref.id,
            url: ref.url,
            name,
            description: artists,
            coverUrl,
            songCount: 1,
            tracks: [track],
            source: "embed",
            truncated: false,
          };
        }

        // Playlist or Album
        const name = String(entity.name ?? entity.title ?? "").trim() || (ref.type === "album" ? "Spotify 专辑" : "Spotify 歌单");
        const description = stripHtml(
          String(entity.description ?? entity.subtitle ?? ""),
        );
        const rawTracks = Array.isArray(entity.trackList) ? entity.trackList : [];
        const tracks: SpotifyParsedTrack[] = [];
        for (let i = 0; i < rawTracks.length; i++) {
          const item = rawTracks[i];
          if (!item || typeof item !== "object") continue;
          const title = String(item.title ?? item.name ?? "").trim();
          if (!title) continue;
          const trackId = extractTrackIdFromUri(item.uri) || (typeof item.uid === "string" ? item.uid : `sp-${i}`);
          const artist =
            Array.isArray(item.artists) && item.artists.length > 0
              ? item.artists.map((a: any) => a?.name).filter(Boolean).join(", ")
              : normalizeArtistSubtitle(item.subtitle);
          const duration = Math.round(Number(item.duration ?? 0) / 1000);
          tracks.push({
            id: trackId,
            name: title,
            artist,
            album: ref.type === "album" ? name : "",
            duration: Number.isFinite(duration) && duration > 0 ? duration : 0,
            coverUrl: ref.type === "album" ? coverUrl : "",
          });
        }

        if (tracks.length === 0 && !entity.name && !entity.title) {
          return null;
        }

        const totalReported = Number(entity.totalCount ?? entity.tracks?.total ?? 0);
        const truncated =
          (Number.isFinite(totalReported) && totalReported > tracks.length) ||
          (ref.type === "playlist" && tracks.length >= EMBED_MAX_TRACKS);

        return {
          type: ref.type,
          id: ref.id,
          url: ref.url,
          name,
          description,
          coverUrl,
          songCount: Number.isFinite(totalReported) && totalReported > tracks.length ? totalReported : tracks.length,
          tracks,
          source: "embed",
          truncated,
        };
      }
    } catch {
      // fall through to meta fallback for single tracks
    }
  }

  // Fallback for single tracks if __NEXT_DATA__ schema changes: use OpenGraph metadata.
  if (ref.type === "track") {
    const ogTitle = extractMetaContent(html, "og:title");
    const ogDesc = extractMetaContent(html, "og:description");
    const ogImage = extractMetaContent(html, "og:image");
    if (ogTitle) {
      // Typical og:description: "Listen to <Track> on Spotify. <Artist> · Song · <Year>."
      let artist = "";
      const artistMatch = /on Spotify\.\s*([^·•]+?)\s*[·•]/i.exec(ogDesc);
      if (artistMatch?.[1]) {
        artist = artistMatch[1].trim();
      }
      const track: SpotifyParsedTrack = {
        id: ref.id,
        name: ogTitle,
        artist,
        album: "",
        duration: 0,
        coverUrl: ogImage,
      };
      return {
        type: "track",
        id: ref.id,
        url: ref.url,
        name: ogTitle,
        description: artist,
        coverUrl: ogImage,
        songCount: 1,
        tracks: [track],
        source: "embed",
        truncated: false,
      };
    }
  }

  return null;
}

export interface SpotifyLinkParserOptions {
  /** Optional Spotify Web API client (used first when Client ID/Secret are configured). */
  webApi?: Pick<
    SpotifyWebApi,
    "hasCreds" | "getTrack" | "getPlaylistDetail" | "getPlaylistTracks" | "getAlbumDetailWithTracks"
  >;
  /** Live Spotify config reader (strictly reads config.spotify.proxyUrl; never falls back to Apple Music proxy). */
  getConfig: () => SpotifyConfig | undefined;
  logger?: Logger;
  /** Optional injected Axios client for unit tests. */
  http?: AxiosInstance;
}

export class SpotifyLinkParser {
  private readonly webApi?: SpotifyLinkParserOptions["webApi"];
  private readonly getConfig: () => SpotifyConfig | undefined;
  private readonly logger?: Logger;
  private readonly http: AxiosInstance;
  private readonly customHttp: boolean;

  constructor(options: SpotifyLinkParserOptions) {
    this.webApi = options.webApi;
    this.getConfig = options.getConfig;
    this.logger = options.logger;
    this.customHttp = Boolean(options.http);
    this.http =
      options.http ??
      axios.create({
        timeout: 15_000,
        headers: {
          "User-Agent": DEFAULT_USER_AGENT,
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
      });
  }

  private getRequestConfig(extra?: AxiosRequestConfig): AxiosRequestConfig {
    const base: AxiosRequestConfig = { ...(extra ?? {}) };
    if (!this.customHttp) {
      const proxyUrl = sanitizeProxyUrl(this.getConfig()?.proxyUrl);
      if (proxyUrl) {
        base.proxy = false;
        base.httpsAgent = createHttpProxyAgent(proxyUrl, 15_000);
      }
    }
    return base;
  }

  /**
   * Resolve a Spotify share short link (`spotify.link/...` / `spoti.fi/...`)
   * to a direct `open.spotify.com` reference, following up to 4 allowed hops.
   */
  async resolveShortLink(shortUrl: string): Promise<SpotifyLinkRef | null> {
    let current = shortUrl;
    for (let hop = 0; hop < 4; hop++) {
      if (!isAllowedShortRedirectHost(current)) return null;
      const direct = parseSpotifyUrl(current);
      if (direct) return direct;

      try {
        const res = await this.http.get(
          current,
          this.getRequestConfig({
            maxRedirects: 0,
            validateStatus: () => true,
            responseType: "text",
          }),
        );
        const location = typeof res.headers?.location === "string" ? res.headers.location : "";
        if (res.status >= 300 && res.status < 400 && location) {
          const nextUrl = new URL(location, current).toString();
          if (!isAllowedShortRedirectHost(nextUrl)) return null;
          current = nextUrl;
          continue;
        }
        // Some spotify.link pages return 200 HTML containing the open.spotify.com target link.
        if (typeof res.data === "string" && res.data.length > 0) {
          const fromHtml = parseSpotifyUrl(res.data);
          if (fromHtml) return fromHtml;
        }
        return null;
      } catch (err) {
        this.logger?.warn({ err, url: current }, "Spotify short link resolution failed");
        throw new SpotifyParseError(
          "无法解析 Spotify 短链（网络连接失败，请检查「设置 → Spotify」中的代理配置）",
          502,
          "NETWORK_ERROR",
        );
      }
    }
    return parseSpotifyUrl(current);
  }

  /**
   * Resolve any supported Spotify input (direct URL, URI, or share short link)
   * into a normalized SpotifyLinkRef.
   */
  async resolveRef(rawInput: string): Promise<SpotifyLinkRef> {
    const direct = parseSpotifyUrl(rawInput);
    if (direct) return direct;

    const shortLink = findSpotifyShortLink(rawInput);
    if (shortLink) {
      const resolved = await this.resolveShortLink(shortLink);
      if (!resolved) {
        throw new SpotifyParseError(
          "无法解析该 Spotify 分享短链，请粘贴完整的 open.spotify.com 链接",
          400,
          "SHORT_LINK_FAILED",
        );
      }
      return resolved;
    }

    throw new SpotifyParseError(
      "请提供有效的 Spotify 歌单、专辑或单曲链接（open.spotify.com / spotify.link / spotify: URI）",
      400,
      "INVALID_URL",
    );
  }

  /**
   * Parse a Spotify playlist / album / track URL.
   * Strategy:
   * 1. If Spotify Web API credentials (clientId + clientSecret) are configured,
   *    try Web API first (supports up to 500 tracks + richer album metadata).
   * 2. If credentials are missing or Web API returns empty/404 (e.g. editorial
   *    playlists restricted for Client Credentials), fall back automatically to
   *    the public keyless Embed page (`open.spotify.com/embed/...`, up to 100 tracks).
   */
  async parse(rawInput: string): Promise<SpotifyParsedResource> {
    const ref = await this.resolveRef(rawInput);

    // 1) Try Web API first when credentials are present
    if (this.webApi?.hasCreds()) {
      try {
        const apiResult = await this.parseViaWebApi(ref);
        if (apiResult) return apiResult;
      } catch (err) {
        this.logger?.debug({ err, ref }, "Spotify Web API lookup failed; falling back to embed");
      }
    }

    // 2) Keyless Embed fallback
    return this.parseViaEmbed(ref);
  }

  private async parseViaWebApi(ref: SpotifyLinkRef): Promise<SpotifyParsedResource | null> {
    if (!this.webApi) return null;

    if (ref.type === "track") {
      const song = await this.webApi.getTrack(ref.id);
      if (!song || !song.name) return null;
      const track: SpotifyParsedTrack = {
        id: song.id || ref.id,
        name: song.name,
        artist: song.artist,
        album: song.album,
        duration: song.duration,
        coverUrl: song.coverUrl,
      };
      return {
        type: "track",
        id: ref.id,
        url: ref.url,
        name: song.name,
        description: song.artist,
        coverUrl: song.coverUrl,
        songCount: 1,
        tracks: [track],
        source: "webapi",
        truncated: false,
      };
    }

    if (ref.type === "album") {
      const album = await this.webApi.getAlbumDetailWithTracks(ref.id);
      if (!album || album.songs.length === 0) return null;
      return {
        type: "album",
        id: ref.id,
        url: ref.url,
        name: album.name,
        description: album.artist,
        coverUrl: album.coverUrl,
        songCount: album.songCount || album.songs.length,
        tracks: album.songs.map((s) => ({
          id: s.id,
          name: s.name,
          artist: s.artist,
          album: s.album,
          duration: s.duration,
          coverUrl: s.coverUrl,
        })),
        source: "webapi",
        truncated: album.songCount > album.songs.length,
      };
    }

    // Playlist
    const [detail, songs] = await Promise.all([
      this.webApi.getPlaylistDetail(ref.id),
      this.webApi.getPlaylistTracks(ref.id),
    ]);
    if (!detail && songs.length === 0) return null;
    if (songs.length === 0) return null;

    const total = detail?.songCount ?? songs.length;
    return {
      type: "playlist",
      id: ref.id,
      url: ref.url,
      name: detail?.name || "Spotify 歌单",
      description: stripHtml(detail?.description ?? ""),
      coverUrl: detail?.coverUrl || songs[0]?.coverUrl || "",
      songCount: total > songs.length ? total : songs.length,
      tracks: songs.map((s) => ({
        id: s.id,
        name: s.name,
        artist: s.artist,
        album: s.album,
        duration: s.duration,
        coverUrl: s.coverUrl,
      })),
      source: "webapi",
      truncated: total > songs.length,
    };
  }

  private async parseViaEmbed(ref: SpotifyLinkRef): Promise<SpotifyParsedResource> {
    const embedUrl = `https://open.spotify.com/embed/${ref.type}/${ref.id}`;
    let res: { status: number; data: unknown };
    try {
      res = await this.http.get(
        embedUrl,
        this.getRequestConfig({
          validateStatus: () => true,
          responseType: "text",
        }),
      );
    } catch (err) {
      this.logger?.warn({ err, embedUrl }, "Spotify embed fetch failed");
      throw new SpotifyParseError(
        "无法连接 Spotify，请在「设置 → Spotify」中检查或配置独立网络代理",
        502,
        "NETWORK_ERROR",
      );
    }

    if (res.status === 404 || res.status === 410) {
      throw new SpotifyParseError(
        "Spotify 链接不存在、已删除或为私密歌单（私密歌单无法公开解析）",
        404,
        "NOT_FOUND",
      );
    }

    if (res.status < 200 || res.status >= 300 || typeof res.data !== "string") {
      throw new SpotifyParseError(
        `Spotify 页面请求失败（HTTP ${res.status}），请稍后重试或检查代理配置`,
        502,
        "NETWORK_ERROR",
      );
    }

    const parsed = parseSpotifyEmbedHtml(res.data, ref);
    if (!parsed) {
      throw new SpotifyParseError(
        "未能从 Spotify 页面解析出曲目信息（可能是私密内容或页面结构变更）",
        502,
        "PARSE_FAILED",
      );
    }
    return parsed;
  }
}

/**
 * Process-wide check mirroring `SpotifyController.isPlaybackReady()`:
 * true iff Spotify is enabled, a librespot/go-librespot binary backend is
 * selectable on this host, and (when Rust `librespot` is selected) OAuth is
 * authorized.
 */
export function isSpotifyDirectPlaybackReady(
  config: Pick<BotConfig, "spotify"> | undefined,
  oauth?: { isAuthorized(): boolean },
  deps?: { goPresent?: () => boolean; rustPresent?: () => boolean },
): boolean {
  if (!config?.spotify?.enabled) return false;
  const goPresent = deps?.goPresent ?? isGoLibrespotPresent;
  const rustPresent = deps?.rustPresent ?? isLibrespotPresent;
  const kind = resolveSpotifyBackendKind(
    config.spotify.backend,
    goPresent(),
    rustPresent(),
  );
  if (!kind) return false;
  if (kind === "librespot" && !oauth?.isAuthorized()) return false;
  return true;
}

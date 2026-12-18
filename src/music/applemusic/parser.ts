import axios, { type AxiosInstance, type AxiosRequestConfig } from "axios";
import type https from "node:https";
import type { AppleMusicConfig } from "../../data/config.js";
import type { Logger } from "../../logger.js";
import { createHttpProxyAgent, maskProxyUrl, sanitizeProxyUrl } from "./http.js";
import {
  formatArtworkUrl,
  parseAppleMusicPlaylistUrl,
  parseAppleMusicUrl,
  type AppleMusicPlaylistData,
  type AppleMusicPlaylistRef,
  type AppleMusicResourceRef,
  type AppleMusicResourceType,
  type AppleMusicTestResult,
  type AppleMusicTrack,
} from "./types.js";

const APPLE_MUSIC_ORIGIN = "https://music.apple.com";
const AMP_API_BASE = "https://amp-api.music.apple.com";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const REQUEST_TIMEOUT_MS = 15_000;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const DEFAULT_TOKEN_TTL_MS = 60 * 60 * 1000;
const MAX_PLAYLIST_TRACKS = 1000;
const MAX_TRACK_PAGES = 20;

export type AppleMusicParseErrorCode =
  | "INVALID_URL"
  | "PRIVATE_TOKEN_REQUIRED"
  | "TOKEN_INVALID"
  | "NOT_FOUND"
  | "UPSTREAM_ERROR"
  | "NETWORK_ERROR";

export class AppleMusicParseError extends Error {
  readonly code: AppleMusicParseErrorCode;
  readonly statusCode: number;

  constructor(code: AppleMusicParseErrorCode, statusCode: number, message: string) {
    super(message);
    this.name = "AppleMusicParseError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface AppleMusicParserOptions {
  getConfig: () => AppleMusicConfig;
  logger?: Logger;
  /** Injectable HTTP client for unit testing. */
  httpClient?: AxiosInstance;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

function decodeJwtExpiryMs(token: string): number {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return Date.now() + DEFAULT_TOKEN_TTL_MS;
    const payloadJson = Buffer.from(parts[1], "base64url").toString("utf-8");
    const payload = JSON.parse(payloadJson) as { exp?: unknown };
    if (typeof payload.exp === "number" && Number.isFinite(payload.exp) && payload.exp > 0) {
      return payload.exp * 1000;
    }
  } catch {
    // ignore malformed payload and use default TTL
  }
  return Date.now() + DEFAULT_TOKEN_TTL_MS;
}

function isNetworkLikeError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; response?: unknown; message?: unknown };
  if (e.response) return false;
  const code = typeof e.code === "string" ? e.code : "";
  if (
    [
      "ECONNREFUSED",
      "ECONNRESET",
      "ETIMEDOUT",
      "ENOTFOUND",
      "EAI_AGAIN",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "ECONNABORTED",
      "ERR_NETWORK",
    ].includes(code)
  ) {
    return true;
  }
  const msg = typeof e.message === "string" ? e.message : "";
  return /timeout|connect|proxy|socket|network|tls|certificate/i.test(msg);
}

function formatReadableNetworkError(err: unknown, proxyUrl: string): string {
  const e = err as { code?: string; message?: string };
  const detail = e?.code || e?.message || "连接超时或被拒绝";
  if (proxyUrl) {
    return `无法连接到 Apple Music（代理 ${maskProxyUrl(proxyUrl)}）：${detail}`;
  }
  return `无法连接到 Apple Music：${detail}（若当前网络无法直连 Apple Music，可在「设置 → Apple Music 歌单解析」中配置 HTTP 代理）`;
}

function ensureLocaleParam(url: string, locale = "zh-Hans-CN"): string {
  try {
    const parsed = new URL(url, AMP_API_BASE);
    if (!parsed.searchParams.has("l")) {
      parsed.searchParams.set("l", locale);
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

function mapAmpTrack(item: any, index: number): AppleMusicTrack | null {
  if (!item || typeof item !== "object") return null;
  const attrs = item.attributes;
  if (!attrs || typeof attrs !== "object") return null;

  const name = typeof attrs.name === "string" ? attrs.name.trim() : "";
  if (!name) return null;

  const artist = typeof attrs.artistName === "string" ? attrs.artistName.trim() : "";
  const album = typeof attrs.albumName === "string" ? attrs.albumName.trim() : "";
  const durationMs =
    typeof attrs.durationInMillis === "number" && Number.isFinite(attrs.durationInMillis)
      ? attrs.durationInMillis
      : 0;
  const duration = durationMs > 0 ? Math.round(durationMs / 1000) : 0;
  const artworkUrl =
    typeof attrs.artwork?.url === "string" ? formatArtworkUrl(attrs.artwork.url, 400) : "";
  const isrc = typeof attrs.isrc === "string" && attrs.isrc.trim() ? attrs.isrc.trim() : undefined;
  const id =
    typeof item.id === "string" && item.id.trim()
      ? item.id.trim()
      : `am-track-${index}`;

  return {
    id,
    name,
    artist: artist || "Unknown Artist",
    album,
    duration,
    coverUrl: artworkUrl,
    ...(isrc ? { isrc } : {}),
  };
}

/**
 * Best-effort parser for Apple Music web SSR `<script id="serialized-server-data">`.
 * Apple Music renders either a JSON array of route intents or a plain object
 * containing `data.sections` with header & track-list items.
 */
export function extractPlaylistFromSerializedServerData(
  html: string,
  ref: AppleMusicPlaylistRef & { kind?: AppleMusicResourceType; trackId?: string },
): AppleMusicPlaylistData | null {
  const scriptMatch =
    /<script[^>]*\bid=["']serialized-server-data["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!scriptMatch || !scriptMatch[1]) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(scriptMatch[1].trim());
  } catch {
    return null;
  }

  let playlistName = "";
  let description = "";
  let coverUrl = "";
  const tracks: AppleMusicTrack[] = [];
  const seenTrackKeys = new Set<string>();

  const pushTrack = (t: AppleMusicTrack | null) => {
    if (!t || tracks.length >= MAX_PLAYLIST_TRACKS) return;
    const key = `${t.id}::${t.name}::${t.artist}`;
    if (seenTrackKeys.has(key)) return;
    seenTrackKeys.add(key);
    tracks.push(t);
  };

  const extractArtwork = (obj: any): string => {
    if (!obj || typeof obj !== "object") return "";
    const direct = obj.artwork?.dictionary?.url ?? obj.artwork?.url ?? obj.dictionary?.url;
    if (typeof direct === "string" && direct.trim()) {
      return formatArtworkUrl(direct, 400);
    }
    if (Array.isArray(obj.artwork?.sources) && obj.artwork.sources.length > 0) {
      const src = obj.artwork.sources[0]?.url;
      if (typeof src === "string") return src;
    }
    return "";
  };

  const extractLinksText = (links: unknown): string => {
    if (!Array.isArray(links)) return "";
    return links
      .map((l: any) => (typeof l?.title === "string" ? l.title.trim() : ""))
      .filter(Boolean)
      .join(" / ");
  };

  const visit = (node: unknown, depth = 0): void => {
    if (!node || typeof node !== "object" || depth > 14) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }

    const rec = node as Record<string, any>;

    // Header section metadata (Apple Music web client schema)
    if (
      typeof rec.itemKind === "string" &&
      (rec.itemKind.toLowerCase().includes("playlistheader") ||
        rec.itemKind.toLowerCase().includes("albumheader") ||
        rec.itemKind.toLowerCase().includes("containerheader"))
    ) {
      if (!playlistName && typeof rec.title === "string" && rec.title.trim()) {
        playlistName = rec.title.trim();
      }
      if (!description) {
        const desc =
          rec.modalPresentationDescriptor?.paragraphText ??
          rec.description?.standard ??
          rec.description?.short ??
          (typeof rec.description === "string" ? rec.description : "") ??
          extractLinksText(rec.subtitleLinks);
        if (typeof desc === "string" && desc.trim()) {
          description = desc.trim();
        }
      }
      if (!coverUrl) {
        coverUrl = extractArtwork(rec);
      }
    }

    // Track-list lockup items
    if (
      typeof rec.itemKind === "string" &&
      rec.itemKind.toLowerCase().includes("tracklockup") &&
      typeof rec.title === "string" &&
      rec.title.trim()
    ) {
      const artist =
        (typeof rec.artistName === "string" && rec.artistName.trim()) ||
        extractLinksText(rec.subtitleLinks) ||
        "Unknown Artist";
      const album =
        (typeof rec.albumName === "string" && rec.albumName.trim()) ||
        extractLinksText(rec.tertiaryLinks) ||
        "";
      const rawDuration =
        typeof rec.duration === "number" && Number.isFinite(rec.duration)
          ? rec.duration > 36000
            ? Math.round(rec.duration / 1000)
            : Math.round(rec.duration)
          : typeof rec.durationInMillis === "number" && Number.isFinite(rec.durationInMillis)
            ? Math.round(rec.durationInMillis / 1000)
            : 0;
      const trackId =
        (typeof rec.contentDescriptor?.identifiers?.storeAdamID === "string" &&
          rec.contentDescriptor.identifiers.storeAdamID) ||
        (typeof rec.id === "string" && rec.id) ||
        `ssr-track-${tracks.length + 1}`;
      pushTrack({
        id: trackId,
        name: rec.title.trim(),
        artist,
        album,
        duration: rawDuration,
        coverUrl: extractArtwork(rec),
      });
      return;
    }

    // Standard Apple Music API resource embedded inside SSR payload
    if (
      (rec.type === "songs" || rec.type === "library-songs") &&
      rec.attributes &&
      typeof rec.attributes === "object"
    ) {
      pushTrack(mapAmpTrack(rec, tracks.length));
      return;
    }

    if (
      (rec.type === "playlists" || rec.type === "library-playlists" || rec.type === "albums") &&
      rec.attributes &&
      typeof rec.attributes === "object"
    ) {
      if (!playlistName && typeof rec.attributes.name === "string") {
        playlistName = rec.attributes.name.trim();
      }
      if (!description) {
        const desc =
          (typeof rec.attributes.description?.standard === "string" &&
            rec.attributes.description.standard.trim()) ||
          (typeof rec.attributes.editorialNotes?.standard === "string" &&
            rec.attributes.editorialNotes.standard.trim()) ||
          (typeof rec.attributes.editorialNotes?.short === "string" &&
            rec.attributes.editorialNotes.short.trim()) ||
          (typeof rec.attributes.artistName === "string" && rec.attributes.artistName.trim()) ||
          "";
        if (desc) description = desc;
      }
      if (!coverUrl && typeof rec.attributes.artwork?.url === "string") {
        coverUrl = formatArtworkUrl(rec.attributes.artwork.url, 400);
      }
    }

    // Recurse into child values
    for (const val of Object.values(rec)) {
      if (val && typeof val === "object") {
        visit(val, depth + 1);
      }
    }
  };

  visit(parsed);

  if (tracks.length === 0 && !playlistName) return null;

  // Fallback title from HTML <title> tag if SSR JSON didn't have header itemKind
  if (!playlistName) {
    const titleMatch = /<title[^>]*>([^<]+)<\/title>/i.exec(html);
    if (titleMatch?.[1]) {
      playlistName = titleMatch[1]
        .replace(/\s*[-–—|]\s*Apple\s*Music.*$/i, "")
        .replace(/^‎+/, "")
        .trim();
    }
  }

  const resolvedKind: AppleMusicResourceType = ref.kind ?? "playlist";
  let finalTracks = tracks;
  if (resolvedKind === "song" && ref.trackId) {
    const matched = tracks.find((t) => t.id === ref.trackId);
    if (matched) {
      finalTracks = [matched];
    }
  }

  // Fallback album name on track items when album SSR track lockups omit tertiaryLinks
  if ((resolvedKind === "album" || resolvedKind === "song") && playlistName) {
    finalTracks = finalTracks.map((t) => (t.album ? t : { ...t, album: playlistName }));
  }

  const fallbackTitle =
    resolvedKind === "album"
      ? "Apple Music 专辑"
      : resolvedKind === "song"
        ? "Apple Music 单曲"
        : "Apple Music 歌单";

  return {
    id: ref.id,
    name: resolvedKind === "song" && finalTracks[0] ? finalTracks[0].name : playlistName || fallbackTitle,
    description,
    coverUrl: coverUrl || finalTracks[0]?.coverUrl || "",
    songCount: finalTracks.length,
    storefront: ref.storefront,
    scope: ref.scope,
    ...(ref.kind ? { kind: resolvedKind } : {}),
    tracks: finalTracks,
  };
}

export class AppleMusicPlaylistParser {
  private readonly getConfig: () => AppleMusicConfig;
  private readonly logger?: Logger;
  private readonly httpClient: AxiosInstance;
  private cachedToken: CachedToken | null = null;
  private inFlightToken: Promise<string> | null = null;
  private cachedProxyUrl = "";
  private cachedProxyAgent: https.Agent | undefined;

  constructor(options: AppleMusicParserOptions) {
    this.getConfig = options.getConfig;
    this.logger = options.logger;
    this.httpClient =
      options.httpClient ??
      axios.create({
        timeout: REQUEST_TIMEOUT_MS,
        headers: {
          "User-Agent": USER_AGENT,
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
      });
  }

  /** Notify parser that proxy / token settings changed. */
  configure(cfg?: Partial<AppleMusicConfig>): void {
    const nextProxy = sanitizeProxyUrl(cfg?.proxyUrl ?? this.getConfig().proxyUrl);
    if (nextProxy !== this.cachedProxyUrl) {
      this.cachedProxyAgent?.destroy();
      this.cachedProxyAgent = undefined;
      this.cachedProxyUrl = "";
      this.cachedToken = null;
    }
  }

  private getAgentForProxy(proxyUrl: string): https.Agent | undefined {
    const clean = sanitizeProxyUrl(proxyUrl);
    if (!clean) return undefined;
    if (clean === this.cachedProxyUrl && this.cachedProxyAgent) {
      return this.cachedProxyAgent;
    }
    // Only cache the agent when it matches the live config's proxyUrl; ad-hoc
    // testConnection candidates create a one-off agent.
    const currentConfigured = sanitizeProxyUrl(this.getConfig().proxyUrl);
    const agent = createHttpProxyAgent(clean, REQUEST_TIMEOUT_MS);
    if (clean === currentConfigured) {
      this.cachedProxyAgent?.destroy();
      this.cachedProxyUrl = clean;
      this.cachedProxyAgent = agent;
    }
    return agent;
  }

  private buildAxiosConfig(
    proxyUrl: string,
    extraHeaders?: Record<string, string>,
    responseType?: AxiosRequestConfig["responseType"],
  ): AxiosRequestConfig {
    const cleanProxy = sanitizeProxyUrl(proxyUrl);
    const agent = cleanProxy ? this.getAgentForProxy(cleanProxy) : undefined;
    return {
      timeout: REQUEST_TIMEOUT_MS,
      proxy: false,
      ...(agent ? { httpsAgent: agent } : {}),
      ...(responseType ? { responseType } : {}),
      headers: {
        "User-Agent": USER_AGENT,
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        ...extraHeaders,
      },
    };
  }

  private isCachedTokenValid(): boolean {
    return Boolean(
      this.cachedToken &&
        this.cachedToken.token &&
        Date.now() + TOKEN_REFRESH_MARGIN_MS < this.cachedToken.expiresAt,
    );
  }

  /**
   * Fetch (or return cached) public anonymous Web Player JWT from Apple Music's
   * web frontend JS bundle. Concurrent callers share one in-flight request.
   */
  async getAnonymousToken(
    storefront = "cn",
    options?: { forceRefresh?: boolean; proxyUrl?: string },
  ): Promise<string> {
    const proxyUrl =
      options?.proxyUrl !== undefined ? options.proxyUrl : this.getConfig().proxyUrl;
    const isAdHocProxy =
      sanitizeProxyUrl(proxyUrl) !== sanitizeProxyUrl(this.getConfig().proxyUrl);

    if (!options?.forceRefresh && !isAdHocProxy && this.isCachedTokenValid()) {
      return this.cachedToken!.token;
    }

    if (!options?.forceRefresh && !isAdHocProxy && this.inFlightToken) {
      return this.inFlightToken;
    }

    const work = this.extractAnonymousTokenFromWeb(storefront, proxyUrl).then((token) => {
      if (!isAdHocProxy) {
        this.cachedToken = {
          token,
          expiresAt: decodeJwtExpiryMs(token),
        };
      }
      return token;
    });

    if (!isAdHocProxy) {
      this.inFlightToken = work.finally(() => {
        if (this.inFlightToken === work) {
          this.inFlightToken = null;
        }
      });
      return this.inFlightToken;
    }

    return work;
  }

  private async extractAnonymousTokenFromWeb(
    storefront: string,
    proxyUrl: string,
  ): Promise<string> {
    const browseUrl = `${APPLE_MUSIC_ORIGIN}/${storefront || "cn"}/browse`;
    const htmlRes = await this.httpClient.get<string>(
      browseUrl,
      this.buildAxiosConfig(proxyUrl, { Accept: "text/html,application/xhtml+xml" }, "text"),
    );
    const html = typeof htmlRes.data === "string" ? htmlRes.data : "";

    const bundlePaths = new Set<string>();
    const primaryRegex = /(?:src|href)=["'](\/assets\/index(?:-legacy)?[^"']*\.js)["']/gi;
    let m: RegExpExecArray | null;
    while ((m = primaryRegex.exec(html)) !== null) {
      bundlePaths.add(m[1]);
    }
    // Secondary match for hashed modulepreload / script tags
    const secondaryRegex = /["'](\/assets\/[^"']*\.js)["']/gi;
    while (bundlePaths.size < 4 && (m = secondaryRegex.exec(html)) !== null) {
      bundlePaths.add(m[1]);
    }

    if (bundlePaths.size === 0) {
      throw new AppleMusicParseError(
        "UPSTREAM_ERROR",
        502,
        "未能从 Apple Music 网页定位前端脚本资源",
      );
    }

    for (const relPath of Array.from(bundlePaths).slice(0, 4)) {
      const jsUrl = new URL(relPath, APPLE_MUSIC_ORIGIN).toString();
      try {
        const jsRes = await this.httpClient.get<string>(
          jsUrl,
          this.buildAxiosConfig(proxyUrl, { Accept: "*/*" }, "text"),
        );
        const jsText = typeof jsRes.data === "string" ? jsRes.data : "";
        const jwtMatch =
          /eyJhbGciOiJFUzI1NiIsImtpZCI6[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.exec(
            jsText,
          ) ??
          /eyJ[A-Za-z0-9_-]{15,}\.eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{20,}/.exec(jsText);
        if (jwtMatch?.[0]) {
          return jwtMatch[0];
        }
      } catch (err) {
        if (isNetworkLikeError(err)) throw err;
        // try next bundle
      }
    }

    throw new AppleMusicParseError(
      "UPSTREAM_ERROR",
      502,
      "未能从 Apple Music 前端资源提取匿名访问令牌",
    );
  }

  private async ampGet<T>(
    url: string,
    opts: {
      storefront: string;
      proxyUrl: string;
      mediaUserToken?: string;
      forceRefreshToken?: boolean;
    },
    retried = false,
  ): Promise<T> {
    const devToken = await this.getAnonymousToken(opts.storefront, {
      forceRefresh: opts.forceRefreshToken || retried,
      proxyUrl: opts.proxyUrl,
    });

    const headers: Record<string, string> = {
      Authorization: `Bearer ${devToken}`,
      Origin: APPLE_MUSIC_ORIGIN,
      Referer: `${APPLE_MUSIC_ORIGIN}/`,
      Accept: "application/json",
    };
    if (opts.mediaUserToken) {
      headers["Music-User-Token"] = opts.mediaUserToken;
    }

    try {
      const res = await this.httpClient.get<T>(url, this.buildAxiosConfig(opts.proxyUrl, headers));
      return res.data;
    } catch (err: any) {
      const status = err?.response?.status;
      if (status === 401 && !retried) {
        this.cachedToken = null;
        return this.ampGet<T>(url, opts, true);
      }
      if (status === 404) {
        throw new AppleMusicParseError(
          "NOT_FOUND",
          404,
          "未找到该 Apple Music 歌单，请确认链接有效且歌单已设为公开",
        );
      }
      if ((status === 401 || status === 403) && opts.mediaUserToken) {
        throw new AppleMusicParseError(
          "TOKEN_INVALID",
          400,
          "Apple Music Media-User-Token 无效或已过期，请在设置中更新，或改用公开分享歌单链接",
        );
      }
      if (isNetworkLikeError(err)) {
        throw new AppleMusicParseError(
          "NETWORK_ERROR",
          502,
          formatReadableNetworkError(err, opts.proxyUrl),
        );
      }
      throw new AppleMusicParseError(
        "UPSTREAM_ERROR",
        502,
        `Apple Music 接口请求失败${status ? ` (HTTP ${status})` : ""}`,
      );
    }
  }

  private async fetchViaAmpApi(
    ref: AppleMusicPlaylistRef,
    cfg: AppleMusicConfig,
  ): Promise<AppleMusicPlaylistData> {
    const isLibrary = ref.scope === "library";
    const mediaUserToken = cfg.mediaUserToken.trim();
    if (isLibrary && !mediaUserToken) {
      throw new AppleMusicParseError(
        "PRIVATE_TOKEN_REQUIRED",
        400,
        "该链接为 Apple Music 私人资料库歌单，请先在 Apple Music 中开启公开分享（链接含 pl.u-），或在「设置 → Apple Music 歌单解析」中填入 Media-User-Token",
      );
    }

    const baseResource = isLibrary
      ? `${AMP_API_BASE}/v1/me/library/playlists/${encodeURIComponent(ref.id)}`
      : `${AMP_API_BASE}/v1/catalog/${ref.storefront}/playlists/${encodeURIComponent(ref.id)}`;

    const metaRes = await this.ampGet<any>(`${baseResource}?l=zh-Hans-CN`, {
      storefront: ref.storefront,
      proxyUrl: cfg.proxyUrl,
      mediaUserToken: isLibrary ? mediaUserToken : undefined,
    });

    const playlistObj = Array.isArray(metaRes?.data) ? metaRes.data[0] : null;
    if (!playlistObj) {
      throw new AppleMusicParseError("NOT_FOUND", 404, "未找到该 Apple Music 歌单");
    }

    const attrs = playlistObj.attributes ?? {};
    const name =
      typeof attrs.name === "string" && attrs.name.trim()
        ? attrs.name.trim()
        : "Apple Music 歌单";
    const description =
      typeof attrs.description?.standard === "string"
        ? attrs.description.standard.trim()
        : typeof attrs.description?.short === "string"
          ? attrs.description.short.trim()
          : "";
    const coverUrl =
      typeof attrs.artwork?.url === "string" ? formatArtworkUrl(attrs.artwork.url, 400) : "";

    const tracks: AppleMusicTrack[] = [];
    const seenIds = new Set<string>();
    const appendItems = (items: unknown) => {
      if (!Array.isArray(items)) return;
      for (const item of items) {
        if (tracks.length >= MAX_PLAYLIST_TRACKS) break;
        const mapped = mapAmpTrack(item, tracks.length);
        if (!mapped) continue;
        const dedupKey = `${mapped.id}::${mapped.name}::${mapped.artist}`;
        if (seenIds.has(dedupKey)) continue;
        seenIds.add(dedupKey);
        tracks.push(mapped);
      }
    };

    const initialTracksRel = playlistObj.relationships?.tracks;
    let nextUrl: string | null = null;

    if (Array.isArray(initialTracksRel?.data) && initialTracksRel.data.length > 0) {
      appendItems(initialTracksRel.data);
      nextUrl =
        typeof initialTracksRel.next === "string" && initialTracksRel.next
          ? ensureLocaleParam(initialTracksRel.next)
          : null;
    } else {
      nextUrl = `${baseResource}/tracks?limit=100&offset=0&l=zh-Hans-CN`;
    }

    let pages = 0;
    while (nextUrl && tracks.length < MAX_PLAYLIST_TRACKS && pages < MAX_TRACK_PAGES) {
      pages++;
      const pageRes = await this.ampGet<any>(nextUrl, {
        storefront: ref.storefront,
        proxyUrl: cfg.proxyUrl,
        mediaUserToken: isLibrary ? mediaUserToken : undefined,
      });
      appendItems(pageRes?.data);
      nextUrl =
        typeof pageRes?.next === "string" && pageRes.next
          ? ensureLocaleParam(pageRes.next)
          : null;
    }

    return {
      id: ref.id,
      name,
      description,
      coverUrl: coverUrl || tracks[0]?.coverUrl || "",
      songCount: tracks.length,
      storefront: ref.storefront,
      scope: ref.scope,
      tracks,
    };
  }

  private async fetchAlbumViaAmpApi(
    ref: AppleMusicResourceRef,
    cfg: AppleMusicConfig,
  ): Promise<AppleMusicPlaylistData> {
    const baseResource = `${AMP_API_BASE}/v1/catalog/${ref.storefront}/albums/${encodeURIComponent(ref.id)}`;
    const metaRes = await this.ampGet<any>(`${baseResource}?l=zh-Hans-CN`, {
      storefront: ref.storefront,
      proxyUrl: cfg.proxyUrl,
    });

    const albumObj = Array.isArray(metaRes?.data) ? metaRes.data[0] : null;
    if (!albumObj) {
      throw new AppleMusicParseError("NOT_FOUND", 404, "未找到该 Apple Music 专辑");
    }

    const attrs = albumObj.attributes ?? {};
    const albumName =
      typeof attrs.name === "string" && attrs.name.trim()
        ? attrs.name.trim()
        : "Apple Music 专辑";
    const artistName =
      typeof attrs.artistName === "string" ? attrs.artistName.trim() : "";
    const editorialDesc =
      typeof attrs.editorialNotes?.standard === "string"
        ? attrs.editorialNotes.standard.trim()
        : typeof attrs.editorialNotes?.short === "string"
          ? attrs.editorialNotes.short.trim()
          : "";
    const description = editorialDesc || artistName;
    const coverUrl =
      typeof attrs.artwork?.url === "string" ? formatArtworkUrl(attrs.artwork.url, 400) : "";

    const tracks: AppleMusicTrack[] = [];
    const seenIds = new Set<string>();
    const appendItems = (items: unknown) => {
      if (!Array.isArray(items)) return;
      for (const item of items) {
        if (tracks.length >= MAX_PLAYLIST_TRACKS) break;
        const mapped = mapAmpTrack(item, tracks.length);
        if (!mapped) continue;
        const enriched: AppleMusicTrack = {
          ...mapped,
          album: mapped.album || albumName,
          coverUrl: mapped.coverUrl || coverUrl,
        };
        const dedupKey = `${enriched.id}::${enriched.name}::${enriched.artist}`;
        if (seenIds.has(dedupKey)) continue;
        seenIds.add(dedupKey);
        tracks.push(enriched);
      }
    };

    const initialTracksRel = albumObj.relationships?.tracks;
    let nextUrl: string | null = null;
    if (Array.isArray(initialTracksRel?.data) && initialTracksRel.data.length > 0) {
      appendItems(initialTracksRel.data);
      nextUrl =
        typeof initialTracksRel.next === "string" && initialTracksRel.next
          ? ensureLocaleParam(initialTracksRel.next)
          : null;
    } else {
      nextUrl = `${baseResource}/tracks?limit=100&offset=0&l=zh-Hans-CN`;
    }

    let pages = 0;
    while (nextUrl && tracks.length < MAX_PLAYLIST_TRACKS && pages < MAX_TRACK_PAGES) {
      pages++;
      const pageRes = await this.ampGet<any>(nextUrl, {
        storefront: ref.storefront,
        proxyUrl: cfg.proxyUrl,
      });
      appendItems(pageRes?.data);
      nextUrl =
        typeof pageRes?.next === "string" && pageRes.next
          ? ensureLocaleParam(pageRes.next)
          : null;
    }

    // If the link targets a specific track via `?i=<trackId>`, pick that exact song.
    if (ref.kind === "song" && ref.trackId) {
      let target = tracks.find((t) => t.id === ref.trackId);
      if (!target) {
        try {
          const songRes = await this.ampGet<any>(
            `${AMP_API_BASE}/v1/catalog/${ref.storefront}/songs/${encodeURIComponent(ref.trackId)}?l=zh-Hans-CN`,
            { storefront: ref.storefront, proxyUrl: cfg.proxyUrl },
          );
          const songObj = Array.isArray(songRes?.data) ? songRes.data[0] : null;
          const mappedSong = songObj ? mapAmpTrack(songObj, 0) : null;
          if (mappedSong) {
            target = {
              ...mappedSong,
              album: mappedSong.album || albumName,
              coverUrl: mappedSong.coverUrl || coverUrl,
            };
          }
        } catch {
          // ignore song fallback error and report not found below
        }
      }
      if (!target) {
        throw new AppleMusicParseError("NOT_FOUND", 404, "未找到该 Apple Music 单曲");
      }
      return {
        id: target.id,
        name: target.name,
        description: target.artist || artistName,
        coverUrl: target.coverUrl || coverUrl,
        songCount: 1,
        storefront: ref.storefront,
        scope: "catalog",
        kind: "song",
        tracks: [target],
      };
    }

    return {
      id: ref.id,
      name: albumName,
      description,
      coverUrl: coverUrl || tracks[0]?.coverUrl || "",
      songCount: tracks.length,
      storefront: ref.storefront,
      scope: "catalog",
      kind: "album",
      tracks,
    };
  }

  private async fetchViaSsrHtml(
    ref: AppleMusicPlaylistRef & { kind?: AppleMusicResourceType; trackId?: string },
    cfg: AppleMusicConfig,
  ): Promise<AppleMusicPlaylistData> {
    try {
      const res = await this.httpClient.get<string>(
        ref.url,
        this.buildAxiosConfig(cfg.proxyUrl, { Accept: "text/html,application/xhtml+xml" }, "text"),
      );
      const html = typeof res.data === "string" ? res.data : "";
      const extracted = extractPlaylistFromSerializedServerData(html, ref);
      if (!extracted) {
        throw new AppleMusicParseError(
          "UPSTREAM_ERROR",
          502,
          "无法从 Apple Music 歌单页面解析曲目数据",
        );
      }
      return extracted;
    } catch (err) {
      if (err instanceof AppleMusicParseError) throw err;
      if (isNetworkLikeError(err)) {
        throw new AppleMusicParseError(
          "NETWORK_ERROR",
          502,
          formatReadableNetworkError(err, cfg.proxyUrl),
        );
      }
      throw new AppleMusicParseError(
        "UPSTREAM_ERROR",
        502,
        `Apple Music 歌单网页降级解析失败：${(err as Error).message}`,
      );
    }
  }

  /** Parse an Apple Music playlist, album, or album-track (`?i=`) URL. */
  async parseUrl(rawUrl: string): Promise<AppleMusicPlaylistData> {
    const ref = parseAppleMusicUrl(rawUrl);
    if (!ref) {
      throw new AppleMusicParseError(
        "INVALID_URL",
        400,
        "无法识别 Apple Music 链接（请粘贴 music.apple.com 歌单或专辑链接）",
      );
    }

    if (ref.kind === "playlist") {
      return this.parsePlaylist(rawUrl);
    }

    const cfg = this.getConfig();
    try {
      return await this.fetchAlbumViaAmpApi(ref, cfg);
    } catch (err) {
      if (err instanceof AppleMusicParseError && err.code === "NOT_FOUND") {
        throw new AppleMusicParseError(
          "NOT_FOUND",
          404,
          ref.kind === "song"
            ? "未找到该 Apple Music 单曲，请确认链接有效"
            : "未找到该 Apple Music 专辑，请确认链接有效",
        );
      }

      if (isNetworkLikeError(err)) {
        throw new AppleMusicParseError(
          "NETWORK_ERROR",
          502,
          formatReadableNetworkError(err, cfg.proxyUrl),
        );
      }

      if (err instanceof AppleMusicParseError && err.code === "NETWORK_ERROR") {
        throw err;
      }

      this.logger?.warn(
        {
          albumId: ref.id,
          trackId: ref.trackId,
          storefront: ref.storefront,
          reason: (err as Error).message,
        },
        "Apple Music album amp-api failed; falling back to SSR serialized-server-data",
      );

      try {
        return await this.fetchViaSsrHtml(ref, cfg);
      } catch (ssrErr) {
        if (ssrErr instanceof AppleMusicParseError && ssrErr.code === "NETWORK_ERROR") {
          throw ssrErr;
        }
        throw err instanceof AppleMusicParseError ? err : ssrErr;
      }
    }
  }

  /** Parse an Apple Music playlist URL into metadata + full track list. */
  async parsePlaylist(rawUrl: string): Promise<AppleMusicPlaylistData> {
    const ref = parseAppleMusicPlaylistUrl(rawUrl);
    if (!ref) {
      throw new AppleMusicParseError(
        "INVALID_URL",
        400,
        "无法识别 Apple Music 歌单链接（请粘贴 music.apple.com 歌单链接）",
      );
    }

    const cfg = this.getConfig();
    try {
      return await this.fetchViaAmpApi(ref, cfg);
    } catch (err) {
      // Do not fall back for private playlists, invalid tokens, missing playlists, or pure network errors.
      if (
        ref.scope === "library" ||
        (err instanceof AppleMusicParseError &&
          (err.code === "PRIVATE_TOKEN_REQUIRED" ||
            err.code === "TOKEN_INVALID" ||
            err.code === "NOT_FOUND"))
      ) {
        throw err;
      }

      if (isNetworkLikeError(err)) {
        throw new AppleMusicParseError(
          "NETWORK_ERROR",
          502,
          formatReadableNetworkError(err, cfg.proxyUrl),
        );
      }

      if (err instanceof AppleMusicParseError && err.code === "NETWORK_ERROR") {
        throw err;
      }

      this.logger?.warn(
        {
          playlistId: ref.id,
          storefront: ref.storefront,
          reason: (err as Error).message,
        },
        "Apple Music amp-api failed; falling back to SSR serialized-server-data",
      );

      try {
        return await this.fetchViaSsrHtml(ref, cfg);
      } catch (ssrErr) {
        // Prefer original error if SSR also fails unexpectedly
        if (ssrErr instanceof AppleMusicParseError && ssrErr.code === "NETWORK_ERROR") {
          throw ssrErr;
        }
        throw err instanceof AppleMusicParseError ? err : ssrErr;
      }
    }
  }

  /** Test connectivity to Apple Music public catalog API and optional Media-User-Token. */
  async testConnection(
    candidate?: Partial<AppleMusicConfig> & { clearMediaUserToken?: boolean },
  ): Promise<AppleMusicTestResult> {
    const stored = this.getConfig();
    const rawProxy =
      candidate && "proxyUrl" in candidate ? candidate.proxyUrl : stored.proxyUrl;
    const proxyUrl = sanitizeProxyUrl(rawProxy);
    if (
      candidate &&
      typeof candidate.proxyUrl === "string" &&
      candidate.proxyUrl.trim() !== "" &&
      !proxyUrl
    ) {
      return {
        ok: false,
        error: "代理地址格式无效，请使用 http:// 或 https:// 开头",
      };
    }

    const mediaUserToken = candidate?.clearMediaUserToken
      ? ""
      : typeof candidate?.mediaUserToken === "string" && candidate.mediaUserToken.trim() !== ""
        ? candidate.mediaUserToken.trim()
        : stored.mediaUserToken.trim();

    try {
      const token = await this.getAnonymousToken("cn", {
        forceRefresh: true,
        proxyUrl,
      });

      await this.httpClient.get(
        `${AMP_API_BASE}/v1/catalog/cn/charts?types=songs&limit=1&l=zh-Hans-CN`,
        this.buildAxiosConfig(proxyUrl, {
          Authorization: `Bearer ${token}`,
          Origin: APPLE_MUSIC_ORIGIN,
          Referer: `${APPLE_MUSIC_ORIGIN}/`,
          Accept: "application/json",
        }),
      );

      if (mediaUserToken) {
        try {
          await this.httpClient.get(
            `${AMP_API_BASE}/v1/me/library/playlists?limit=1&l=zh-Hans-CN`,
            this.buildAxiosConfig(proxyUrl, {
              Authorization: `Bearer ${token}`,
              "Music-User-Token": mediaUserToken,
              Origin: APPLE_MUSIC_ORIGIN,
              Referer: `${APPLE_MUSIC_ORIGIN}/`,
              Accept: "application/json",
            }),
          );
          return {
            ok: true,
            storefront: "cn",
            anonymousTokenOk: true,
            libraryTokenChecked: true,
            libraryTokenOk: true,
            message: "公开歌单目录与私有资料库 Token 均验证通过",
          };
        } catch (libErr: any) {
          const status = libErr?.response?.status;
          return {
            ok: false,
            storefront: "cn",
            anonymousTokenOk: true,
            libraryTokenChecked: true,
            libraryTokenOk: false,
            error:
              status === 401 || status === 403
                ? "公开歌单连接正常，但 Media-User-Token 无效或已过期"
                : `公开歌单连接正常，但私有歌单检测失败${status ? ` (HTTP ${status})` : ""}`,
          };
        }
      }

      return {
        ok: true,
        storefront: "cn",
        anonymousTokenOk: true,
        libraryTokenChecked: false,
        message: "Apple Music 公开歌单解析连通正常",
      };
    } catch (err) {
      const msg =
        err instanceof AppleMusicParseError
          ? err.message
          : isNetworkLikeError(err)
            ? formatReadableNetworkError(err, proxyUrl)
            : `连接测试失败：${(err as Error).message}`;
      return {
        ok: false,
        anonymousTokenOk: false,
        error: msg,
      };
    }
  }
}

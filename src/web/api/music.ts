import express, { Router, type Response } from "express";
import type { MusicProvider, Song, Album, SearchResult } from "../../music/provider.js";
import { YouTubeProvider } from "../../music/youtube.js";
import { isSubsonicQuality, type SubsonicProvider } from "../../music/subsonic.js";
import type { Logger } from "../../logger.js";
import { isProviderEnabled, defaultPlatform, saveConfig, DEFAULT_MUSIC_DOWNLOAD_CONFIG, type BotConfig } from "../../data/config.js";
import {
  DownloadManager,
  isDownloadablePlatform,
  isValidDownloadQuality,
  isAllowedHttpUrl,
  detectAudioExtension,
  buildDownloadFilename,
  streamUpstreamAudio,
  type DownloadablePlatform,
} from "../../music/download.js";
import type { BotDatabase } from "../../data/database.js";
import { requirePermission } from "../middleware/requirePermission.js";
import { requireNotGuest } from "../middleware/requireNotGuest.js";
import { authorize } from "../middleware/authorize.js";
import {
  AppleMusicParseError,
  parseAppleMusicPlaylistUrl,
  parseAppleMusicUrl,
  type AppleMusicPlaylistService,
} from "../../music/applemusic/index.js";
import {
  SpotifyLinkParser,
  SpotifyParseError,
  isSpotifyDirectPlaybackReady,
  isSpotifyInput,
} from "../../music/spotify/link-parser.js";
import type { SpotifyProvider } from "../../music/spotify/provider.js";
import {
  parsePlaylistRef,
  parseSongRef,
  findShareShortLink,
  resolveShareLink,
} from "../../bot/song-ref.js";

/**
 * Body cap for a local upload. express.raw buffers the whole body in memory,
 * so this is also the peak RAM one upload can cost — raised from 200mb for
 * video (#149), which is far bigger than audio for the same song, but kept
 * well short of "any video file at all" for that reason. Only the audio track
 * survives to disk.
 */
export const LOCAL_UPLOAD_LIMIT = "500mb";

/**
 * Body parser for the local-upload route.
 *
 * `type` includes "video/*" (#149): the browser sends the File's own MIME
 * type, so an .mp4 arrives as video/mp4 and used to be rejected by this
 * filter before ever reaching the provider. Only the audio track is kept —
 * uploadAudio remuxes it out on the way in.
 *
 * express.raw hands an oversize body to the default error handler, which
 * answers with an HTML page carrying a stack trace and absolute server paths
 * (unless NODE_ENV=production, which this project never sets). Video makes
 * hitting the cap far more likely than audio did, so that one case is
 * translated into the same JSON shape the rest of this route returns. Any
 * other body-parser error is passed on untouched.
 *
 * Exported as a factory so tests can drive the identical path with a small
 * limit instead of allocating half a gigabyte.
 */
export function createLocalUploadBody(limit: string): express.RequestHandler {
  const raw = express.raw({
    type: ["audio/*", "video/*", "application/octet-stream"],
    limit,
  });
  return (req, res, next) => {
    raw(req, res, (err?: unknown) => {
      if (!err) {
        next();
        return;
      }
      const e = err as { type?: string; status?: number };
      if (e?.type === "entity.too.large" || e?.status === 413) {
        res.status(413).json({ error: `文件太大，单个文件上限 ${limit}` });
        return;
      }
      next(err);
    });
  };
}

const localUploadBody = createLocalUploadBody(LOCAL_UPLOAD_LIMIT);

export function createMusicRouter(
  neteaseProvider: MusicProvider,
  qqProvider: MusicProvider,
  bilibiliProvider: MusicProvider,
  logger: Logger,
  localProvider?: MusicProvider,
  config?: BotConfig,
  kugouProvider?: MusicProvider,
  spotifyProvider?: MusicProvider,
  jellyfinProvider?: MusicProvider,
  // When set (alongside config), a quality change is persisted to config.json so
  // it survives a restart (#125). Omitted by unit-test routers → no persistence.
  configPath?: string,
  db?: BotDatabase,
  appleMusicService?: AppleMusicPlaylistService,
  subsonicProvider?: MusicProvider & Pick<SubsonicProvider, "getCover" | "getLatestAlbums">,
  spotifyOAuth?: { isAuthorized(): boolean },
  spotifyLinkParser?: SpotifyLinkParser,
): Router {
  const router = Router();
  const youtubeProvider: MusicProvider = new YouTubeProvider();
  const spotifyWebApi =
    typeof (spotifyProvider as SpotifyProvider | undefined)?.getWebApi === "function"
      ? (spotifyProvider as SpotifyProvider).getWebApi()
      : undefined;
  const resolvedSpotifyParser =
    spotifyLinkParser ??
    new SpotifyLinkParser({
      webApi: spotifyWebApi,
      getConfig: () => config?.spotify,
      logger: logger.child({ component: "spotify-link-parser" }),
    });
  const downloadManager = new DownloadManager(
    () => config?.musicDownload ?? DEFAULT_MUSIC_DOWNLOAD_CONFIG,
  );

  function getUserCookieForPlatform(req: express.Request, platform: string): string | undefined {
    if (!db || !req.user?.id) return undefined;
    const cookie = db.getUserCookie(req.user.id, platform);
    return cookie ?? undefined;
  }

  function isLocalAudioEnabled(): boolean {
    return config?.localAudioEnabled !== false;
  }

  function getProvider(platform?: string): MusicProvider {
    if (platform === "bilibili") return bilibiliProvider;
    if (platform === "youtube") return youtubeProvider;
    if (platform === "local" && localProvider) return localProvider;
    if (platform === "kugou" && kugouProvider) return kugouProvider;
    if (platform === "spotify" && spotifyProvider) return spotifyProvider;
    if (platform === "jellyfin" && jellyfinProvider) return jellyfinProvider;
    if (platform === "subsonic" && subsonicProvider) return subsonicProvider;
    return platform === "qq" ? qqProvider : neteaseProvider;
  }

  /**
   * Provider gating for user-supplied platform params. No platform → the
   * configured default (see defaultPlatform(); netease in the default config).
   * A disabled platform gets a friendly 400 and null back — the handler must
   * return immediately. Without a config (unit-test routers), everything
   * stays enabled.
   */
  function resolveProvider(platform: unknown, res: Response): MusicProvider | null {
    const requested = typeof platform === "string" && platform ? platform : undefined;
    const target = requested ?? (config ? defaultPlatform(config) : "netease");
    if (config ? !isProviderEnabled(config, target) : target === "subsonic") {
      res.status(400).json({ error: `音源未启用：${target} (provider disabled)` });
      return null;
    }
    if (target === "subsonic" && !subsonicProvider) {
      res.status(501).json({ error: "Subsonic 音源未配置" });
      return null;
    }
    return getProvider(target);
  }

  router.post(
    "/local/upload",
    authorize({ capability: "player.queue", guestFlag: "addToQueue" }),
    (_req, res, next) => {
      if (!isLocalAudioEnabled()) {
        res.status(403).json({ error: "本地音频播放已关闭" });
        return;
      }
      next();
    },
    localUploadBody,
    async (req, res) => {
      try {
        if (!localProvider) {
          res.status(501).json({ error: "Local upload is not configured" });
          return;
        }
        const uploadCapable = localProvider as MusicProvider & {
          uploadAudio?: (input: { buffer: Buffer; originalName: string; mimeType?: string }) => Promise<unknown>;
        };
        if (typeof uploadCapable.uploadAudio !== "function") {
          res.status(501).json({ error: "Local upload is not supported" });
          return;
        }
        if (!Buffer.isBuffer(req.body)) {
          res.status(400).json({ error: "raw audio body is required" });
          return;
        }
        const headerName = req.header("x-filename") || req.header("x-file-name") || "audio";
        let originalName = headerName;
        try {
          originalName = decodeURIComponent(headerName);
        } catch {
          // Keep the raw header value if it is not URI encoded.
        }
        const song = await uploadCapable.uploadAudio({
          buffer: req.body,
          originalName,
          mimeType: req.header("content-type") || undefined,
        });
        res.json({ song });
      } catch (err) {
        logger.warn({ err }, "Local audio upload failed");
        res.status(400).json({ error: (err as Error).message });
      }
    },
  );

  router.get("/search", async (req, res) => {
    try {
      const { q, platform, limit, offset } = req.query;
      if (!q) {
        res.status(400).json({ error: "q (query) is required" });
        return;
      }
      if (platform === "local" && !isLocalAudioEnabled()) {
        res.json({ songs: [], playlists: [], albums: [] });
        return;
      }
      const provider = resolveProvider(platform, res);
      if (!provider) return;
      // Server-side pagination: offset lets the web load past the first page.
      // Clamp to >= 0 so a bad/negative value falls back to the first page.
      const parsedOffset = Math.max(0, parseInt(offset as string) || 0);
      const result = await provider.search(
        q as string,
        parseInt(limit as string) || 20,
        parsedOffset
      );
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Search failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get("/search/all", async (req, res) => {
    try {
      const { q, limit } = req.query;
      if (!q) {
        res.status(400).json({ error: "q (query) is required" });
        return;
      }
      const parsedLimit = parseInt(limit as string) || 20;
      // Spotify is intentionally EXCLUDED from unified /search/all in Stage 1:
      // its tracks are metadata-only (not yet playable) until the librespot audio
      // backend lands (Stage 2/3), so surfacing them in the default all-sources
      // view would only yield results that get skipped. Spotify search remains
      // available from its own tab via /search?platform=spotify.
      // Provider gating (#enabledProviders): disabled sources are skipped, not
      // searched. Jellyfin (an opt-in source) leads the merged results when
      // enabled — a self-hosted library match is almost always the wanted one.
      const enabled = (p: string) => config ? isProviderEnabled(config, p) : p !== "subsonic";
      const none: SearchResult = { songs: [], albums: [], playlists: [] };
      const [jellyfinResult, subsonicResult, neteaseResult, qqResult, bilibiliResult, localResult, kugouResult] = await Promise.allSettled([
        jellyfinProvider && enabled("jellyfin") ? jellyfinProvider.search(q as string, parsedLimit) : Promise.resolve(none),
        subsonicProvider && enabled("subsonic") ? subsonicProvider.search(q as string, parsedLimit) : Promise.resolve(none),
        enabled("netease") ? neteaseProvider.search(q as string, parsedLimit) : Promise.resolve(none),
        enabled("qq") ? qqProvider.search(q as string, parsedLimit) : Promise.resolve(none),
        enabled("bilibili") ? bilibiliProvider.search(q as string, parsedLimit) : Promise.resolve(none),
        localProvider && isLocalAudioEnabled() ? localProvider.search(q as string, parsedLimit) : Promise.resolve(none),
        kugouProvider && enabled("kugou") ? kugouProvider.search(q as string, parsedLimit) : Promise.resolve(none),
      ]);

      const songs = [
        ...(jellyfinResult.status === "fulfilled" ? jellyfinResult.value.songs : []),
        ...(subsonicResult.status === "fulfilled" ? subsonicResult.value.songs : []),
        ...(neteaseResult.status === "fulfilled" ? neteaseResult.value.songs : []),
        ...(qqResult.status === "fulfilled" ? qqResult.value.songs : []),
        ...(bilibiliResult.status === "fulfilled" ? bilibiliResult.value.songs : []),
        ...(localResult.status === "fulfilled" ? localResult.value.songs : []),
        ...(kugouResult.status === "fulfilled" ? kugouResult.value.songs : []),
      ];
      const albums = [
        ...(jellyfinResult.status === "fulfilled" ? jellyfinResult.value.albums : []),
        ...(subsonicResult.status === "fulfilled" ? subsonicResult.value.albums : []),
        ...(neteaseResult.status === "fulfilled" ? neteaseResult.value.albums : []),
        ...(qqResult.status === "fulfilled" ? qqResult.value.albums : []),
      ];
      const playlists = [
        ...(jellyfinResult.status === "fulfilled" ? jellyfinResult.value.playlists : []),
        ...(subsonicResult.status === "fulfilled" ? subsonicResult.value.playlists : []),
        ...(neteaseResult.status === "fulfilled" ? neteaseResult.value.playlists : []),
        ...(qqResult.status === "fulfilled" ? qqResult.value.playlists : []),
      ];
      const artists = [
        ...(subsonicResult.status === "fulfilled" ? subsonicResult.value.artists ?? [] : []),
        ...(neteaseResult.status === "fulfilled" ? neteaseResult.value.artists ?? [] : []),
        ...(qqResult.status === "fulfilled" ? qqResult.value.artists ?? [] : []),
      ];

      res.json({ songs, albums, playlists, artists });
    } catch (err) {
      logger.error({ err }, "Unified search failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get("/song/:id", async (req, res) => {
    try {
      if (req.query.platform === "local" && !isLocalAudioEnabled()) {
        res.status(403).json({ error: "本地音频播放已关闭" });
        return;
      }
      const provider = resolveProvider(req.query.platform, res);
      if (!provider) return;
      const song = await provider.getSongDetail(req.params.id);
      if (!song) {
        res.status(404).json({ error: "Song not found" });
        return;
      }
      res.json(song);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get("/playlist/:id", async (req, res) => {
    try {
      const provider = resolveProvider(req.query.platform, res);
      if (!provider) return;
      const userCookie = getUserCookieForPlatform(req, provider.platform);
      const songs = await (provider as any).getPlaylistSongs(req.params.id, userCookie);
      res.json({ songs });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get("/recommend/playlists", async (req, res) => {
    try {
      const provider = resolveProvider(req.query.platform, res);
      if (!provider) return;
      const userCookie = getUserCookieForPlatform(req, provider.platform);
      const playlists = await provider.getRecommendPlaylists(userCookie);
      res.json({ playlists });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get("/album/:id", async (req, res) => {
    try {
      const provider = resolveProvider(req.query.platform, res);
      if (!provider) return;
      const songs = await provider.getAlbumSongs(req.params.id);
      res.json({ songs });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get("/lyrics/:id", async (req, res) => {
    try {
      const provider = resolveProvider(req.query.platform, res);
      if (!provider) return;
      const lyrics = await provider.getLyrics(req.params.id);
      res.json({ lyrics });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get("/artist/:id", async (req, res) => {
    try {
      const provider = resolveProvider(req.query.platform, res);
      if (!provider) return;
      if (!provider.getArtistDetail) {
        res.status(501).json({ error: "Not supported by this provider" });
        return;
      }
      // Each piece degrades independently: a source that cannot list albums (or
      // a transient upstream failure) must not take the hero or the songs down
      // with it, so every call falls back to an empty value.
      const [artist, songs, albums] = await Promise.all([
        provider.getArtistDetail(req.params.id).catch(() => null),
        provider.getArtistSongs
          ? provider.getArtistSongs(req.params.id).catch(() => [] as Song[])
          : Promise.resolve([] as Song[]),
        provider.getArtistAlbums
          ? provider.getArtistAlbums(req.params.id).catch(() => [] as Album[])
          : Promise.resolve([] as Album[]),
      ]);
      if (!artist) {
        res.status(404).json({ error: "Artist not found" });
        return;
      }
      res.json({ artist, songs, albums });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get("/recommend/songs", requireNotGuest, async (req, res) => {
    try {
      const provider = resolveProvider(req.query.platform, res);
      if (!provider) return;
      if (!provider.getDailyRecommendSongs) {
        res.status(501).json({ error: "Not supported by this provider" });
        return;
      }
      const userCookie = getUserCookieForPlatform(req, provider.platform);
      const songs = await provider.getDailyRecommendSongs(userCookie);
      res.json({ songs });
    } catch (err) {
      logger.error({ err }, "Get daily recommend songs failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get("/personal/fm", requireNotGuest, async (req, res) => {
    try {
      const provider = resolveProvider(req.query.platform, res);
      if (!provider) return;
      if (!provider.getPersonalFm) {
        res.status(501).json({ error: "Not supported by this provider" });
        return;
      }
      const userCookie = getUserCookieForPlatform(req, provider.platform);
      const songs = await provider.getPersonalFm(userCookie);
      res.json({ songs });
    } catch (err) {
      logger.error({ err }, "Get personal FM failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get("/user/playlists", requireNotGuest, async (req, res) => {
    try {
      const provider = resolveProvider(req.query.platform, res);
      if (!provider) return;
      if (!provider.getUserPlaylists) {
        res.status(501).json({ error: "Not supported by this provider" });
        return;
      }
      const userCookie = getUserCookieForPlatform(req, provider.platform);
      const playlists = await provider.getUserPlaylists(userCookie);
      res.json({ playlists });
    } catch (err) {
      logger.error({ err }, "Get user playlists failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post("/song/like", requireNotGuest, async (req, res) => {
    try {
      const { platform, songId, like } = req.body ?? {};
      if (!songId || typeof songId !== "string") {
        res.status(400).json({ error: "songId is required" });
        return;
      }
      const provider = resolveProvider(platform, res);
      if (!provider) return;
      if (!provider.likeSong) {
        res.status(501).json({ error: `Not supported by provider: ${provider.platform}` });
        return;
      }
      const userCookie = getUserCookieForPlatform(req, provider.platform);
      const isLike = like !== false;
      logger.info(
        { platform: provider.platform, songId, isLike, userId: req.user?.id, hasUserCookie: Boolean(userCookie) },
        "Processing song like request"
      );
      const success = await provider.likeSong(songId, isLike, userCookie);
      if (success) {
        logger.info(
          { platform: provider.platform, songId, isLike, userId: req.user?.id },
          "Song like operation succeeded"
        );
        res.json({ success: true, message: isLike ? "已添加到喜爱歌单" : "已从喜爱歌单移除" });
      } else {
        logger.warn(
          { platform: provider.platform, songId, isLike, userId: req.user?.id },
          "Provider rejected song like operation (check provider logs for upstream details)"
        );
        const errMsg = provider.platform === "qq"
          ? "QQ音乐官方限制直接修改默认【我喜欢】歌单，建议使用【添加到歌单】存入您的自建歌单"
          : "操作失败，平台未开放网页端写入权限或凭证已过期";
        res.status(502).json({ error: errMsg });
      }
    } catch (err) {
      logger.error({ err, platform: req.body?.platform, songId: req.body?.songId }, "Like song failed with error");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post("/playlist/add-song", requireNotGuest, async (req, res) => {
    try {
      const { platform, playlistId, songId } = req.body ?? {};
      if (!playlistId || typeof playlistId !== "string") {
        res.status(400).json({ error: "playlistId is required" });
        return;
      }
      if (!songId || typeof songId !== "string") {
        res.status(400).json({ error: "songId is required" });
        return;
      }
      const provider = resolveProvider(platform, res);
      if (!provider) return;
      if (!provider.addSongToPlaylist) {
        res.status(501).json({ error: `Not supported by provider: ${provider.platform}` });
        return;
      }
      const userCookie = getUserCookieForPlatform(req, provider.platform);
      logger.info(
        { platform: provider.platform, playlistId, songId, userId: req.user?.id, hasUserCookie: Boolean(userCookie) },
        "Processing add song to playlist request"
      );
      const success = await provider.addSongToPlaylist(playlistId, songId, userCookie);
      if (success) {
        logger.info(
          { platform: provider.platform, playlistId, songId, userId: req.user?.id },
          "Add song to playlist operation succeeded"
        );
        res.json({ success: true, message: "已成功添加到歌单" });
      } else {
        logger.warn(
          { platform: provider.platform, playlistId, songId, userId: req.user?.id },
          "Provider rejected add song to playlist operation (check provider logs for upstream details)"
        );
        const isFav = playlistId === "201" || playlistId === "3252653813";
        const errMsg = (provider.platform === "qq" && isFav)
          ? "QQ音乐官方限制直接修改默认【我喜欢】歌单，建议选择您的自建歌单添加"
          : "添加失败，可能凭证已过期或无权限修改该歌单";
        res.status(502).json({ error: errMsg });
      }
    } catch (err) {
      logger.error({ err, platform: req.body?.platform, playlistId: req.body?.playlistId, songId: req.body?.songId }, "Add song to playlist failed with error");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get("/playlist/:id/detail", async (req, res) => {
    try {
      const provider = resolveProvider(req.query.platform, res);
      if (!provider) return;
      if (!provider.getPlaylistDetail) {
        res.status(501).json({ error: "Not supported by this provider" });
        return;
      }
      const userCookie = getUserCookieForPlatform(req, provider.platform);
      const detail = await (provider as any).getPlaylistDetail(req.params.id, userCookie);
      if (!detail) {
        res.status(404).json({ error: "Playlist not found" });
        return;
      }
      res.json({ playlist: detail });
    } catch (err) {
      logger.error({ err }, "Get playlist detail failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // B站热门视频
  router.get("/bilibili/popular", async (req, res) => {
    try {
      const provider = bilibiliProvider as any;
      if (provider.getPopularVideos) {
        const limit = parseInt(req.query.limit as string) || 20;
        const songs = await provider.getPopularVideos(limit);
        res.json({ songs });
      } else {
        res.json({ songs: [] });
      }
    } catch (err) {
      logger.error({ err }, "Get bilibili popular failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // B站分P列表查询
  router.get("/bilibili/parts", async (req, res) => {
    try {
      const bvid = (req.query.bvid as string)?.trim();
      if (!bvid) {
        res.status(400).json({ error: "bvid is required" });
        return;
      }
      const provider = bilibiliProvider as any;
      if (typeof provider.getVideoParts === "function") {
        const result = await provider.getVideoParts(bvid);
        if (!result) {
          res.status(404).json({ error: "Video not found" });
          return;
        }
        res.json(result);
      } else {
        res.status(501).json({ error: "Not supported" });
      }
    } catch (err) {
      logger.error({ err }, "Get bilibili parts failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Enabled sources + default platform, for the web UI (source tabs, default
  // search/playback source). Without a config (unit-test routers) everything
  // reports enabled with the legacy netease default.
  router.get("/providers", (_req, res) => {
    const ALL_PLATFORMS = [
      "jellyfin",
      "subsonic",
      "netease",
      "qq",
      "bilibili",
      "youtube",
      "kugou",
      "spotify",
      "local",
    ];
    res.json({
      enabled: ALL_PLATFORMS.filter((p) => (p !== "subsonic" || (subsonicProvider && config)) && (!config || isProviderEnabled(config, p))),
      default: config ? defaultPlatform(config) : "netease",
    });
  });

  router.get("/subsonic/latest-albums", async (req, res) => {
    if (!resolveProvider("subsonic", res) || !subsonicProvider) return;
    const requested = typeof req.query.limit === "string" ? Number(req.query.limit) : NaN;
    const limit = Number.isSafeInteger(requested) && requested > 0 ? requested : undefined;
    try {
      res.json({ albums: await subsonicProvider.getLatestAlbums(limit) });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      logger.error({ err: error }, "Subsonic latest albums failed");
      res.status(502).json({ error: error.message });
    }
  });

  router.get("/subsonic/cover", async (req, res) => {
    if (!resolveProvider("subsonic", res) || !subsonicProvider) return;
    if (typeof req.query.id !== "string") {
      res.sendStatus(400);
      return;
    }
    try {
      const cover = await subsonicProvider.getCover(req.query.id);
      if (!cover) {
        res.sendStatus(404);
        return;
      }
      res.set("Cache-Control", "private, max-age=300").type(cover.contentType).send(cover.data);
    } catch {
      res.sendStatus(502);
    }
  });

  // ─── Jellyfin home-page data ───────────────────────────────────────────
  // The concrete JellyfinProvider surface these endpoints consume; the router
  // only knows the MusicProvider interface, so narrow structurally (same
  // pattern as localProvider.uploadAudio above).
  type JellyfinHomeProvider = MusicProvider & {
    getLatestAlbums?: (limit?: number) => Promise<Album[]>;
    getMostPlayed?: (limit?: number) => Promise<Song[]>;
    getFavoriteSongs?: (limit?: number) => Promise<Song[]>;
    getGenres?: (limit?: number) => Promise<{ id: string; name: string }[]>;
    getGenreSongs?: (genreId: string, limit?: number) => Promise<Song[]>;
  };
  const jellyfinHome = jellyfinProvider as JellyfinHomeProvider | undefined;

  /** 501 when no provider is wired, 400 when the source is disabled. */
  function jellyfinOrReject(res: Response): JellyfinHomeProvider | null {
    if (!jellyfinHome) {
      res.status(501).json({ error: "Jellyfin provider not configured" });
      return null;
    }
    if (config && !isProviderEnabled(config, "jellyfin")) {
      res.status(400).json({ error: "音源未启用：jellyfin (provider disabled)" });
      return null;
    }
    return jellyfinHome;
  }

  router.get("/jellyfin/latest-albums", async (req, res) => {
    try {
      const p = jellyfinOrReject(res);
      if (!p) return;
      const limit = parseInt(req.query.limit as string) || 12;
      res.json({ albums: (await p.getLatestAlbums?.(limit)) ?? [] });
    } catch (err) {
      logger.error({ err }, "Jellyfin latest albums failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get("/jellyfin/most-played", async (req, res) => {
    try {
      const p = jellyfinOrReject(res);
      if (!p) return;
      const limit = parseInt(req.query.limit as string) || 12;
      res.json({ songs: (await p.getMostPlayed?.(limit)) ?? [] });
    } catch (err) {
      logger.error({ err }, "Jellyfin most played failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Favorites are account-level data — guests don't get them (matches the
  // requireNotGuest gate on /user/playlists).
  router.get("/jellyfin/favorites", requireNotGuest, async (req, res) => {
    try {
      const p = jellyfinOrReject(res);
      if (!p) return;
      const limit = parseInt(req.query.limit as string) || 100;
      res.json({ songs: (await p.getFavoriteSongs?.(limit)) ?? [] });
    } catch (err) {
      logger.error({ err }, "Jellyfin favorites failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get("/jellyfin/genres", async (req, res) => {
    try {
      const p = jellyfinOrReject(res);
      if (!p) return;
      const limit = parseInt(req.query.limit as string) || 30;
      res.json({ genres: (await p.getGenres?.(limit)) ?? [] });
    } catch (err) {
      logger.error({ err }, "Jellyfin genres failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.get("/jellyfin/genre/:id/songs", async (req, res) => {
    try {
      const p = jellyfinOrReject(res);
      if (!p) return;
      const limit = parseInt(req.query.limit as string) || 100;
      res.json({ songs: (await p.getGenreSongs?.(req.params.id, limit)) ?? [] });
    } catch (err) {
      logger.error({ err }, "Jellyfin genre songs failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Get current quality
  router.get("/quality", requireNotGuest, (_req, res) => {
    res.json({
      netease: neteaseProvider.getQuality(),
      qq: qqProvider.getQuality(),
      bilibili: bilibiliProvider.getQuality(),
      local: localProvider?.getQuality() ?? "original",
      kugou: kugouProvider?.getQuality() ?? "128",
      spotify: spotifyProvider?.getQuality() ?? "320",
      jellyfin: jellyfinProvider?.getQuality() ?? "direct",
      subsonic: subsonicProvider?.getQuality() ?? config?.audioQuality.subsonic ?? "direct",
    });
  });

  // Set quality
  router.post("/quality", requirePermission("quality"), (req, res) => {
    const { quality, platform } = req.body;
    if (platform === "subsonic") {
      if (!config || !isProviderEnabled(config, platform)) {
        res.status(400).json({ error: "Subsonic 音源未启用" });
        return;
      }
      if (!isSubsonicQuality(quality)) {
        res.status(400).json({ error: "无效的 Subsonic 音质选项" });
        return;
      }
      if (!subsonicProvider) {
        res.status(501).json({ error: "Subsonic 音源未配置" });
        return;
      }
    }
    if (!quality) {
      res.status(400).json({ error: "quality is required" });
      return;
    }
    if (!platform || platform === "netease") {
      neteaseProvider.setQuality(quality);
    }
    if (!platform || platform === "qq") {
      qqProvider.setQuality(quality);
    }
    if (!platform || platform === "bilibili") {
      bilibiliProvider.setQuality(quality);
    }
    if ((!platform || platform === "kugou") && kugouProvider) {
      kugouProvider.setQuality(quality);
    }
    if ((!platform || platform === "spotify") && spotifyProvider) {
      spotifyProvider.setQuality(quality);
    }
    // Safe in the platform-less broadcast: JellyfinProvider.setQuality ignores
    // values outside its own tier list (direct/320/192/128).
    if ((!platform || platform === "jellyfin") && jellyfinProvider) {
      jellyfinProvider.setQuality(quality);
    }
    // Online-source quality changes must not override a private server's
    // direct-stream setting or opt it into transcoding.
    if (platform === "subsonic") {
      subsonicProvider?.setQuality(quality);
    }

    // Persist the (post-apply) per-provider quality so it survives a restart
    // (#125). Snapshotting each provider's getQuality() AFTER setQuality captures
    // exactly what each one accepted (jellyfin ignores foreign tiers, kugou maps
    // aliases), so replaying these on startup reproduces this state faithfully.
    if (config && configPath) {
      config.audioQuality = {
        netease: neteaseProvider.getQuality(),
        qq: qqProvider.getQuality(),
        bilibili: bilibiliProvider.getQuality(),
        kugou: kugouProvider?.getQuality() ?? config.audioQuality.kugou,
        jellyfin: jellyfinProvider?.getQuality() ?? config.audioQuality.jellyfin,
        subsonic: subsonicProvider?.getQuality() ?? config.audioQuality.subsonic,
      };
      try {
        saveConfig(configPath, config);
      } catch (err) {
        logger.warn({ err }, "Failed to persist audio quality");
      }
    }

    logger.info({ quality, platform }, "Audio quality changed");
    res.json({ success: true, quality });
  });

  // ─── Music download (proxy streaming, netease/qq/kugou only) ──────────
  interface ResolvedDownloadTarget {
    platform: DownloadablePlatform;
    songId: string;
    quality: string;
    url: string;
    name: string;
    artist: string;
  }

  async function resolveDownloadTarget(params: {
    platform: unknown;
    songId: unknown;
    quality: unknown;
    name: unknown;
    artist: unknown;
    res: Response;
  }): Promise<ResolvedDownloadTarget | null> {
    const { res } = params;
    const songId = typeof params.songId === "string" ? params.songId.trim() : "";
    if (!songId) {
      res.status(400).json({ error: "id is required" });
      return null;
    }

    const platform = typeof params.platform === "string" ? params.platform.trim() : "";
    if (!isDownloadablePlatform(platform)) {
      res.status(400).json({ error: "仅支持下载网易云、QQ音乐和酷狗音乐的歌曲" });
      return null;
    }

    const provider = resolveProvider(platform, res);
    if (!provider) return null;

    let quality: string | undefined;
    if (params.quality !== undefined && params.quality !== "") {
      if (typeof params.quality !== "string" || !isValidDownloadQuality(params.quality)) {
        res.status(400).json({ error: "不支持的音质档位" });
        return null;
      }
      quality = params.quality;
    }

    // Always use bot-shared platform cookies (never userCookie override).
    const urlResult = await provider.getSongUrl(songId, quality);
    if (!urlResult?.url) {
      res.status(404).json({
        error: "无法获取该歌曲的下载地址（可能无版权或需在服务端登录对应平台账号）",
      });
      return null;
    }

    // Strictly refuse trial fragments.
    if (urlResult.trialDuration !== undefined) {
      res.status(403).json({
        error: `该歌曲为 VIP / 版权受限曲目，当前仅能获取 ${urlResult.trialDuration} 秒试听片段，已禁止下载`,
      });
      return null;
    }

    if (!isAllowedHttpUrl(urlResult.url)) {
      res.status(502).json({ error: "上游返回的下载地址无效" });
      return null;
    }

    let name = typeof params.name === "string" ? params.name.trim() : "";
    let artist = typeof params.artist === "string" ? params.artist.trim() : "";
    if (!name || !artist) {
      try {
        const detail = await provider.getSongDetail(songId);
        if (detail) {
          const detailName = detail.name?.trim() ?? "";
          const detailArtist = detail.artist?.trim() ?? "";
          if (!name && detailName && !(platform === "kugou" && detailName === "未知歌曲")) {
            name = detailName;
          }
          if (!artist && detailArtist && !(platform === "kugou" && detailArtist === "未知歌手")) {
            artist = detailArtist;
          }
        }
      } catch {
        // Metadata enrichment is best-effort.
      }
    }

    return {
      platform,
      songId,
      quality: quality ?? provider.getQuality(),
      url: urlResult.url,
      name,
      artist,
    };
  }

  router.post(
    "/download/prepare",
    requireNotGuest,
    requirePermission("music.download"),
    async (req, res) => {
      try {
        if (!config?.musicDownload?.enabled) {
          res.status(403).json({ error: "音乐下载功能未启用，请联系管理员在设置中开启" });
          return;
        }
        if (downloadManager.isFull()) {
          res.status(429).json({ error: "当前下载任务已达上限，请稍后再试" });
          return;
        }

        const { platform, id, quality, name, artist } = req.body ?? {};
        const target = await resolveDownloadTarget({
          platform,
          songId: id,
          quality,
          name,
          artist,
          res,
        });
        if (!target) return;

        const ext = detectAudioExtension(target.url);
        const filename = buildDownloadFilename(target.artist, target.name, ext);
        const ticket = downloadManager.createTicket({
          userId: req.user!.id,
          platform: target.platform,
          songId: target.songId,
          quality: target.quality,
          url: target.url,
          name: target.name,
          artist: target.artist,
          ext,
          filename,
        });

        res.json({
          token: ticket.token,
          filename: ticket.filename,
          ext: ticket.ext,
          quality: ticket.quality,
          platform: ticket.platform,
        });
      } catch (err) {
        logger.error({ err }, "Music download prepare failed");
        res.status(500).json({ error: (err as Error).message });
      }
    },
  );

  router.get(
    "/download/stream/:token",
    requireNotGuest,
    requirePermission("music.download"),
    async (req, res) => {
      if (!config?.musicDownload?.enabled) {
        res.status(403).json({ error: "音乐下载功能未启用，请联系管理员在设置中开启" });
        return;
      }

      const token = typeof req.params.token === "string" ? req.params.token : "";
      const ticket = token ? downloadManager.consumeTicket(token, req.user!.id) : null;
      if (!ticket) {
        res.status(404).json({ error: "下载链接已失效，请重新点击下载" });
        return;
      }

      const release = downloadManager.tryAcquire();
      if (!release) {
        res.status(429).json({ error: "当前下载任务已达上限，请稍后再试" });
        return;
      }

      try {
        logger.info(
          {
            userId: req.user?.id,
            username: req.user?.username,
            platform: ticket.platform,
            songId: ticket.songId,
            quality: ticket.quality,
            filename: ticket.filename,
          },
          "Music download started",
        );

        await streamUpstreamAudio({
          url: ticket.url,
          platform: ticket.platform,
          artist: ticket.artist,
          name: ticket.name,
          rateLimitKbps: config.musicDownload.rateLimitKbps,
          req,
          res,
          logger,
        });
      } finally {
        release();
      }
    },
  );

  router.get(
    "/download",
    requireNotGuest,
    requirePermission("music.download"),
    async (req, res) => {
      if (!config?.musicDownload?.enabled) {
        res.status(403).json({ error: "音乐下载功能未启用，请联系管理员在设置中开启" });
        return;
      }

      const release = downloadManager.tryAcquire();
      if (!release) {
        res.status(429).json({ error: "当前下载任务已达上限，请稍后再试" });
        return;
      }

      try {
        const target = await resolveDownloadTarget({
          platform: req.query.platform,
          songId: req.query.id,
          quality: req.query.quality,
          name: req.query.name,
          artist: req.query.artist,
          res,
        });
        if (!target) return;

        const initialExt = detectAudioExtension(target.url);
        const filename = buildDownloadFilename(target.artist, target.name, initialExt);
        logger.info(
          {
            userId: req.user?.id,
            username: req.user?.username,
            platform: target.platform,
            songId: target.songId,
            quality: target.quality,
            filename,
          },
          "Music download started",
        );

        await streamUpstreamAudio({
          url: target.url,
          platform: target.platform,
          artist: target.artist,
          name: target.name,
          rateLimitKbps: config.musicDownload.rateLimitKbps,
          req,
          res,
          logger,
        });
      } catch (err) {
        logger.error({ err }, "Direct music download failed");
        if (!res.headersSent && !res.destroyed) {
          res.status(500).json({ error: (err as Error).message });
        }
      } finally {
        release();
      }
    },
  );

  // ─── Unified playlist URL parser (Apple Music + NetEase / QQ / Bilibili / YouTube / Kugou) ───
  router.post("/playlist/parse-url", async (req, res) => {
    const rawUrl = typeof req.body?.url === "string" ? req.body.url.trim() : "";
    if (!rawUrl) {
      res.status(400).json({ error: "请提供有效的歌单链接" });
      return;
    }

    // 1) Apple Music playlist / album / track URL
    const amRef = parseAppleMusicUrl(rawUrl);
    if (amRef) {
      if (!appleMusicService) {
        res.status(501).json({ error: "Apple Music 解析服务未配置" });
        return;
      }
      try {
        const playlist =
          amRef.kind !== "playlist" && typeof appleMusicService.parseUrl === "function"
            ? await appleMusicService.parseUrl(rawUrl)
            : await appleMusicService.parsePlaylist(rawUrl);
        const resourceType = playlist.kind ?? amRef.kind ?? "playlist";
        res.json({
          kind: "applemusic",
          url: rawUrl,
          resourceType,
          playlist: {
            id: playlist.id,
            name: playlist.name,
            description: playlist.description,
            coverUrl: playlist.coverUrl,
            songCount: playlist.songCount,
            storefront: playlist.storefront,
            scope: playlist.scope,
            resourceType,
            tracks: playlist.tracks,
          },
        });
        return;
      } catch (err) {
        if (err instanceof AppleMusicParseError) {
          res.status(err.statusCode).json({ error: err.message, code: err.code });
          return;
        }
        logger.error({ err }, "Apple Music URL parse failed");
        res.status(502).json({ error: (err as Error).message });
        return;
      }
    }

    // 1.5) Spotify playlist / album / track URL (or spotify.link / spoti.fi short link)
    if (isSpotifyInput(rawUrl)) {
      try {
        const resource = await resolvedSpotifyParser.parse(rawUrl);
        const directPlayback = isSpotifyDirectPlaybackReady(config, spotifyOAuth);
        res.json({
          kind: "spotify",
          url: resource.url,
          directPlayback,
          resourceType: resource.type,
          source: resource.source,
          playlist: {
            id: resource.id,
            name: resource.name,
            description: resource.description,
            coverUrl: resource.coverUrl,
            songCount: resource.songCount,
            truncated: resource.truncated === true,
            tracks: resource.tracks,
          },
        });
        return;
      } catch (err) {
        if (err instanceof SpotifyParseError) {
          res.status(err.statusCode).json({ error: err.message, code: err.code });
          return;
        }
        logger.error({ err }, "Spotify link parse failed");
        res.status(502).json({ error: (err as Error).message });
        return;
      }
    }

    // 2) Native platform playlist URL or Bilibili video URL (direct or mobile share short link)
    let resolvedUrl = rawUrl;
    let ref = parsePlaylistRef(resolvedUrl);
    let songRef = ref ? null : parseSongRef(resolvedUrl);
    if (!ref && !(songRef && songRef.platform === "bilibili")) {
      const shortLink = findShareShortLink(rawUrl);
      if (shortLink) {
        const target = await resolveShareLink(shortLink);
        if (target) {
          resolvedUrl = target;
          ref = parsePlaylistRef(resolvedUrl);
          songRef = ref ? null : parseSongRef(resolvedUrl);
        }
        if (!ref && !(songRef && songRef.platform === "bilibili")) {
          res.status(400).json({ error: "无法解析该分享短链，请粘贴完整的视频或歌单链接" });
          return;
        }
      }
    }

    // 2a) Bilibili video link / BV / av / b23.tv -> video preview (with all parts when multi-P)
    if (!ref && songRef && songRef.platform === "bilibili") {
      const provider = resolveProvider("bilibili", res);
      if (!provider) return;
      try {
        const hasExplicitPage = /[?&]p=\d+/i.test(songRef.id);
        const biliLike = provider as MusicProvider & {
          getVideoParts?: (bvid: string) => Promise<{
            bvid: string;
            title: string;
            coverUrl: string;
            artist: string;
            parts: Array<{ part: number; cid: number; title: string; duration: number }>;
          } | null>;
        };

        if (!hasExplicitPage && typeof biliLike.getVideoParts === "function") {
          const partsRes = await biliLike.getVideoParts(songRef.id);
          if (partsRes && partsRes.parts.length > 0) {
            const multi = partsRes.parts.length > 1;
            const songs: Song[] = partsRes.parts.map((p) => ({
              id: multi ? `${partsRes.bvid}?p=${p.part}` : partsRes.bvid,
              name: multi
                ? p.title && p.title !== partsRes.title
                  ? `${partsRes.title} - P${p.part} ${p.title}`
                  : `${partsRes.title} (P${p.part})`
                : partsRes.title,
              artist: partsRes.artist,
              album: "",
              duration: p.duration ?? 0,
              coverUrl: partsRes.coverUrl,
              platform: "bilibili",
            }));
            res.json({
              kind: "native",
              platform: "bilibili",
              resourceType: "video",
              playlist: {
                id: partsRes.bvid,
                name: partsRes.title || partsRes.bvid,
                description: partsRes.artist ? `UP主：${partsRes.artist}` : "",
                coverUrl: partsRes.coverUrl,
                songCount: songs.length,
                platform: "bilibili",
                songs,
              },
            });
            return;
          }
        }

        const song = await provider.getSongDetail(songRef.id);
        if (!song) {
          res.status(404).json({ error: "未找到该 B 站视频（可能已删除或不可访问）" });
          return;
        }
        const normalizedSong: Song = { ...song, platform: "bilibili" };
        res.json({
          kind: "native",
          platform: "bilibili",
          resourceType: "video",
          playlist: {
            id: normalizedSong.id,
            name: normalizedSong.name || normalizedSong.id,
            description: normalizedSong.artist ? `UP主：${normalizedSong.artist}` : "",
            coverUrl: normalizedSong.coverUrl,
            songCount: 1,
            platform: "bilibili",
            songs: [normalizedSong],
          },
        });
        return;
      } catch (err) {
        logger.error({ err, videoId: songRef.id }, "Bilibili video URL parse failed");
        res.status(502).json({ error: (err as Error).message });
        return;
      }
    }

    if (!ref) {
      res.status(400).json({
        error: "无法识别该链接（支持网易云、QQ音乐、Spotify、Apple Music、B站视频/收藏夹、YouTube、酷狗）",
      });
      return;
    }

    const provider = resolveProvider(ref.platform, res);
    if (!provider) return;

    try {
      const userCookie = getUserCookieForPlatform(req, provider.platform);
      const [detailRes, songsRes] = await Promise.allSettled([
        provider.getPlaylistDetail
          ? (provider as any).getPlaylistDetail(ref.id, userCookie)
          : Promise.resolve(null),
        (provider as any).getPlaylistSongs(ref.id, userCookie),
      ]);

      const detail = detailRes.status === "fulfilled" ? detailRes.value : null;
      const songs: Song[] =
        songsRes.status === "fulfilled" && Array.isArray(songsRes.value)
          ? songsRes.value.map((s: Song) => ({ ...s, platform: provider.platform }))
          : [];

      if (!detail && songs.length === 0) {
        res.status(404).json({ error: "歌单不存在、为空或当前账号无权访问" });
        return;
      }

      res.json({
        kind: "native",
        platform: provider.platform,
        playlist: {
          id: ref.id,
          name: detail?.name || "歌单",
          description: detail?.description || "",
          coverUrl: detail?.coverUrl || songs[0]?.coverUrl || "",
          songCount: songs.length || detail?.songCount || 0,
          platform: provider.platform,
          songs,
        },
      });
    } catch (err) {
      logger.error({ err, platform: ref.platform, playlistId: ref.id }, "Native playlist URL parse failed");
      res.status(502).json({ error: (err as Error).message });
    }
  });

  // ─── Apple Music playlist parser (no Platform enum intrusion) ─────────
  router.post("/applemusic/parse-playlist", async (req, res) => {
    const rawUrl = typeof req.body?.url === "string" ? req.body.url.trim() : "";
    if (!rawUrl || !parseAppleMusicPlaylistUrl(rawUrl)) {
      res.status(400).json({ error: "请提供有效的 Apple Music 歌单链接（music.apple.com/.../playlist/...）" });
      return;
    }
    if (!appleMusicService) {
      res.status(501).json({ error: "Apple Music 歌单解析服务未配置" });
      return;
    }
    try {
      const playlist = await appleMusicService.parsePlaylist(rawUrl);
      res.json({
        playlist: {
          id: playlist.id,
          name: playlist.name,
          description: playlist.description,
          coverUrl: playlist.coverUrl,
          songCount: playlist.songCount,
          storefront: playlist.storefront,
          scope: playlist.scope,
          tracks: playlist.tracks,
        },
      });
    } catch (err) {
      if (err instanceof AppleMusicParseError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      logger.error({ err }, "Apple Music playlist parse failed");
      res.status(502).json({ error: (err as Error).message });
    }
  });

  return router;
}

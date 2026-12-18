import { describe, it, expect, vi } from "vitest";
import express from "express";
import request from "supertest";
import pino from "pino";
import { createPlayerRouter } from "./player.js";
import { createMusicRouter } from "./music.js";
import type { BotManager } from "../../bot/manager.js";
import type { MusicProvider } from "../../music/provider.js";
import { getDefaultConfig } from "../../data/config.js";
import {
  SpotifyLinkParser,
  SpotifyParseError,
  type SpotifyParsedResource,
} from "../../music/spotify/link-parser.js";
import { BotInstance } from "../../bot/instance.js";
import type { SpotifyController } from "../../music/spotify/controller.js";
import type { BotDatabase } from "../../data/database.js";
import type { AvatarStore } from "../../data/avatars.js";
import type { AppleMusicPlaylistService } from "../../music/applemusic/index.js";

const SAMPLE_PLAYLIST_URL = "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M";
const SAMPLE_TRACK_ID = "4cOdK2wGLETKBW3PvgPWqT";

function dummyProvider(platform: MusicProvider["platform"]): MusicProvider {
  return {
    platform,
    search: vi.fn().mockResolvedValue({ songs: [], playlists: [], albums: [] }),
    getSongUrl: vi.fn().mockResolvedValue({ url: `https://example.com/${platform}.mp3` }),
    getSongDetail: vi.fn().mockResolvedValue(null),
    getPlaylistSongs: vi.fn().mockResolvedValue([]),
    getAlbumSongs: vi.fn().mockResolvedValue([]),
    getRecommendPlaylists: vi.fn().mockResolvedValue([]),
    getLyrics: vi.fn().mockResolvedValue([]),
    getQrCode: vi.fn().mockResolvedValue({ qrUrl: "", key: "" }),
    checkQrCodeStatus: vi.fn().mockResolvedValue("expired"),
    setCookie: vi.fn(),
    getCookie: vi.fn().mockReturnValue(""),
    setQuality: vi.fn(),
    getQuality: vi.fn().mockReturnValue("320"),
    getAuthStatus: vi.fn().mockResolvedValue({ loggedIn: false }),
  };
}

describe("music router POST /playlist/parse-url for Spotify", () => {
  it("parses Spotify URL even when spotify.enabled is false, reporting directPlayback: false", async () => {
    const cfg = getDefaultConfig();
    cfg.spotify.enabled = false;

    const fakeParsed: SpotifyParsedResource = {
      type: "playlist",
      id: "37i9dQZF1DXcBWIGoYBM5M",
      url: SAMPLE_PLAYLIST_URL,
      name: "Today's Top Hits",
      description: "Hits",
      coverUrl: "https://i.scdn.co/cover.jpg",
      songCount: 1,
      source: "embed",
      truncated: false,
      tracks: [
        {
          id: SAMPLE_TRACK_ID,
          name: "Never Gonna Give You Up",
          artist: "Rick Astley",
          album: "",
          duration: 213,
          coverUrl: "",
        },
      ],
    };

    const fakeParser = {
      parse: vi.fn().mockResolvedValue(fakeParsed),
    } as unknown as SpotifyLinkParser;

    const app = express();
    app.use(express.json());
    app.use(
      "/api/music",
      createMusicRouter(
        dummyProvider("netease"),
        dummyProvider("qq"),
        dummyProvider("bilibili"),
        pino({ level: "silent" }),
        undefined,
        cfg,
        dummyProvider("kugou"),
        dummyProvider("spotify"),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { isAuthorized: () => false },
        fakeParser,
      ),
    );

    const res = await request(app)
      .post("/api/music/playlist/parse-url")
      .send({ url: SAMPLE_PLAYLIST_URL });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      kind: "spotify",
      url: SAMPLE_PLAYLIST_URL,
      directPlayback: false,
      resourceType: "playlist",
      source: "embed",
      playlist: {
        id: "37i9dQZF1DXcBWIGoYBM5M",
        name: "Today's Top Hits",
        songCount: 1,
      },
    });
    expect(res.body.playlist.tracks).toHaveLength(1);
  });

  it("maps SpotifyParseError statusCode and code cleanly", async () => {
    const cfg = getDefaultConfig();
    const fakeParser = {
      parse: vi.fn().mockRejectedValue(new SpotifyParseError("不存在", 404, "NOT_FOUND")),
    } as unknown as SpotifyLinkParser;

    const app = express();
    app.use(express.json());
    app.use(
      "/api/music",
      createMusicRouter(
        dummyProvider("netease"),
        dummyProvider("qq"),
        dummyProvider("bilibili"),
        pino({ level: "silent" }),
        undefined,
        cfg,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        fakeParser,
      ),
    );

    const res = await request(app)
      .post("/api/music/playlist/parse-url")
      .send({ url: SAMPLE_PLAYLIST_URL });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "不存在", code: "NOT_FOUND" });
  });
});

describe("player router Spotify link routes & PASSTHROUGH fix", () => {
  function mount(user: any, botOverrides: Record<string, any> = {}) {
    const spotifyProvider = dummyProvider("spotify");
    const neteaseProvider = dummyProvider("netease");
    const bot = {
      id: "bot-1",
      getProviderFor: vi.fn((p: string) => (p === "spotify" ? spotifyProvider : neteaseProvider)),
      importSpotifyResource: vi.fn().mockResolvedValue({
        ok: true,
        playbackMode: "direct",
        resourceType: "playlist",
        message: "Spotify 歌单「Hits」已加载 10 首（Spotify 直接播放）",
        playlistName: "Hits",
        totalCount: 10,
        matchedCount: 10,
        unmatchedCount: 0,
        backgroundPending: 0,
        breakdown: { netease: 0, qq: 0, kugou: 0 },
      }),
      playSpotifyTrack: vi.fn().mockResolvedValue({
        ok: true,
        playbackMode: "cross-platform",
        message: "已匹配 [网易云] 加入队列：晴天 - 周杰伦",
        matchedSong: {
          id: "n1",
          name: "晴天",
          artist: "周杰伦",
          album: "叶惠美",
          duration: 269,
          coverUrl: "",
          platform: "netease",
        },
      }),
      ...botOverrides,
    };
    const botManager = {
      getBot: vi.fn((id: string) => (id === "bot-1" ? bot : undefined)),
    } as unknown as BotManager;

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).user = user;
      next();
    });
    app.use("/api/player", createPlayerRouter(botManager, pino({ level: "silent" })));
    return { app, bot, spotifyProvider, neteaseProvider };
  }

  it("POST /:botId/spotify/play-url validates input, checks guest flag, and forwards mode", async () => {
    const admin = { id: "u1", username: "admin", role: "admin", bots: "all" };
    const { app, bot } = mount(admin);

    const bad = await request(app)
      .post("/api/player/bot-1/spotify/play-url")
      .send({ url: "https://example.com/not-spotify" });
    expect(bad.status).toBe(400);

    const ok = await request(app)
      .post("/api/player/bot-1/spotify/play-url")
      .send({ url: SAMPLE_PLAYLIST_URL, mode: "append" });
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    expect(ok.body.playbackMode).toBe("direct");
    expect(bot.importSpotifyResource).toHaveBeenCalledWith(
      SAMPLE_PLAYLIST_URL,
      "append",
      "admin",
      "u1",
    );

    const deniedGuest = {
      id: "g1",
      username: "guest",
      role: "guest",
      bots: "all",
      guest: { playCollection: false },
    };
    const guestRes = await request(mount(deniedGuest).app)
      .post("/api/player/bot-1/spotify/play-url")
      .send({ url: SAMPLE_PLAYLIST_URL });
    expect(guestRes.status).toBe(403);
  });

  it("POST /:botId/spotify/play-track enforces per-action permissions", async () => {
    const guestAddOnly = {
      id: "g1",
      username: "guest",
      role: "guest",
      bots: "all",
      guest: { addToQueue: true, playNow: false, playNext: false },
    };
    const { app, bot } = mount(guestAddOnly);
    const track = {
      id: SAMPLE_TRACK_ID,
      name: "晴天",
      artist: "周杰伦",
      album: "叶惠美",
      duration: 269,
      coverUrl: "",
    };

    expect(
      (await request(app).post("/api/player/bot-1/spotify/play-track").send({ track, action: "play" })).status,
    ).toBe(403);
    expect(
      (await request(app).post("/api/player/bot-1/spotify/play-track").send({ track, action: "playNext" })).status,
    ).toBe(403);

    const ok = await request(app)
      .post("/api/player/bot-1/spotify/play-track")
      .send({ track, action: "add" });
    expect(ok.status).toBe(200);
    expect(ok.body.playbackMode).toBe("cross-platform");
    expect(bot.playSpotifyTrack).toHaveBeenCalledWith(track, "add", "guest", "g1");
  });

  it("POST /:botId/play-playlist resolves platform:'spotify' to spotifyProvider (PASSTHROUGH fix)", async () => {
    const admin = { id: "u1", username: "admin", role: "admin", bots: "all" };
    const { app, bot, spotifyProvider, neteaseProvider } = mount(admin);
    const res = await request(app)
      .post("/api/player/bot-1/play-playlist")
      .send({ playlistId: "pl1", platform: "spotify" });

    expect(res.status).toBe(200);
    expect(bot.getProviderFor).toHaveBeenCalledWith("spotify");
    expect(spotifyProvider.getPlaylistSongs).toHaveBeenCalledWith("pl1", undefined);
    expect(neteaseProvider.getPlaylistSongs).not.toHaveBeenCalled();
  });
});

describe("BotInstance Spotify dual-route playback (direct librespot vs cross-platform)", () => {
  function createTestBot(opts: { playbackReady: boolean; parsed: SpotifyParsedResource }) {
    const cfg = getDefaultConfig();
    cfg.spotify.enabled = opts.playbackReady;

    const fakeSpotifyController = {
      on: vi.fn(),
      stop: vi.fn(),
      pause: vi.fn().mockResolvedValue(undefined),
      resume: vi.fn().mockResolvedValue(undefined),
      seek: vi.fn().mockResolvedValue(undefined),
      isAvailable: vi.fn().mockReturnValue(opts.playbackReady),
      isPlaybackReady: vi.fn().mockReturnValue(opts.playbackReady),
      ensureStarted: vi.fn().mockResolvedValue(opts.playbackReady),
      playTrack: vi.fn().mockResolvedValue(opts.playbackReady),
      getPcmStream: vi.fn(),
    } as unknown as SpotifyController;

    const fakeParser = {
      parse: vi.fn().mockResolvedValue(opts.parsed),
    } as unknown as SpotifyLinkParser;

    const fakeAppleService = {
      parsePlaylist: vi.fn(),
      matchTrack: vi.fn().mockResolvedValue({
        platform: "netease",
        score: 92,
        isTrial: false,
        song: {
          id: "ne-1",
          name: "Matched Song",
          artist: "Matched Artist",
          album: "Matched Album",
          duration: 210,
          coverUrl: "",
          platform: "netease",
        },
      }),
    } as unknown as AppleMusicPlaylistService;

    const bot = new BotInstance({
      id: "bot-sp",
      name: "Spotify Test Bot",
      tsOptions: { host: "127.0.0.1", port: 9987, nickname: "Bot" } as any,
      neteaseProvider: dummyProvider("netease"),
      qqProvider: dummyProvider("qq"),
      bilibiliProvider: dummyProvider("bilibili"),
      youtubeProvider: dummyProvider("youtube"),
      kugouProvider: dummyProvider("kugou"),
      spotifyProvider: dummyProvider("spotify"),
      appleMusicService: fakeAppleService,
      spotifyLinkParser: fakeParser,
      spotifyControllerFactory: () => fakeSpotifyController,
      database: {
        getProfileConfig: vi.fn().mockReturnValue(null),
        saveProfileConfig: vi.fn(),
        recordPlayHistory: vi.fn(),
        getSongLoudness: vi.fn().mockReturnValue(null),
        saveSongLoudness: vi.fn(),
      } as unknown as BotDatabase,
      config: cfg,
      logger: pino({ level: "silent" }),
      avatarStore: {} as AvatarStore,
    });

    // Simulate connected bot & stub resolveAndPlay so we don't spawn ffmpeg/librespot
    (bot as any).connected = true;
    const resolveAndPlaySpy = vi.spyOn(bot, "resolveAndPlay").mockResolvedValue(true);
    return { bot, fakeAppleService, resolveAndPlaySpy };
  }

  const samplePlaylist: SpotifyParsedResource = {
    type: "playlist",
    id: "37i9dQZF1DXcBWIGoYBM5M",
    url: SAMPLE_PLAYLIST_URL,
    name: "My Mix",
    description: "",
    coverUrl: "",
    songCount: 2,
    source: "embed",
    tracks: [
      { id: SAMPLE_TRACK_ID, name: "Track 1", artist: "Artist 1", album: "", duration: 200, coverUrl: "" },
      { id: "5cOdK2wGLETKBW3PvgPWqU", name: "Track 2", artist: "Artist 2", album: "", duration: 190, coverUrl: "" },
    ],
  };

  it("plays natively as platform:'spotify' when librespot is ready", async () => {
    const { bot, fakeAppleService, resolveAndPlaySpy } = createTestBot({
      playbackReady: true,
      parsed: samplePlaylist,
    });

    const res = await bot.importSpotifyResource(SAMPLE_PLAYLIST_URL, "replace", "alice", "u1");
    expect(res.ok).toBe(true);
    expect(res.playbackMode).toBe("direct");
    expect(fakeAppleService.matchTrack).not.toHaveBeenCalled();
    expect(resolveAndPlaySpy).toHaveBeenCalledTimes(1);
    const queued = bot.getQueue();
    expect(queued).toHaveLength(2);
    expect(queued[0].platform).toBe("spotify");
    expect(queued[0].id).toBe(SAMPLE_TRACK_ID);
  });

  it("falls back to cross-platform matching when librespot is not ready", async () => {
    const { bot, fakeAppleService, resolveAndPlaySpy } = createTestBot({
      playbackReady: false,
      parsed: samplePlaylist,
    });

    const res = await bot.importSpotifyResource(SAMPLE_PLAYLIST_URL, "replace", "alice", "u1");
    expect(res.ok).toBe(true);
    expect(res.playbackMode).toBe("cross-platform");
    expect(res.matchedCount).toBe(2);
    expect(res.breakdown.netease).toBe(2);
    expect(fakeAppleService.matchTrack).toHaveBeenCalledTimes(2);
    expect(resolveAndPlaySpy).toHaveBeenCalledTimes(1);
    const queued = bot.getQueue();
    expect(queued).toHaveLength(2);
    expect(queued[0].platform).toBe("netease");
    expect(queued[0].id).toBe("ne-1");
  });
});

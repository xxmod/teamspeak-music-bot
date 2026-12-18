import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import http from "node:http";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import pino from "pino";
import { AxiosError } from "axios";
import { existsSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MusicProvider, SearchResult } from "../../music/provider.js";
import { SubsonicProvider } from "../../music/subsonic.js";
import { getDefaultConfig, loadConfig, type BotConfig } from "../../data/config.js";
import { createDatabase, type BotDatabase } from "../../data/database.js";
import { createUserStore } from "../../data/users.js";
import { createSessionStore } from "../../data/sessions.js";
import { createPermissionStore } from "../../data/permissions.js";
import { createRequireAuth } from "../middleware/requireAuth.js";
import { SESSION_COOKIE_NAME } from "../auth/validateSession.js";
import { createMusicRouter, createLocalUploadBody } from "./music.js";

const empty: SearchResult = { songs: [], albums: [], playlists: [] };

function fakeProvider(platform: MusicProvider["platform"]): MusicProvider {
  return {
    platform,
    search: vi.fn().mockResolvedValue(empty),
  } as unknown as MusicProvider;
}

describe("music router GET /search offset pagination", () => {
  let app: express.Express;
  let netease: MusicProvider;

  beforeEach(() => {
    netease = fakeProvider("netease");
    const router = createMusicRouter(
      netease,
      fakeProvider("qq"),
      fakeProvider("bilibili"),
      pino({ level: "silent" })
    );
    app = express();
    app.use("/api/music", router);
  });

  it("parses offset and passes it as the 3rd arg to provider.search", async () => {
    const res = await request(app).get("/api/music/search?q=hello&limit=20&offset=20");
    expect(res.status).toBe(200);
    expect(netease.search).toHaveBeenCalledWith("hello", 20, 20);
  });

  it("defaults a missing offset to 0", async () => {
    const res = await request(app).get("/api/music/search?q=hello&limit=20");
    expect(res.status).toBe(200);
    expect(netease.search).toHaveBeenCalledWith("hello", 20, 0);
  });

  it("clamps a negative offset to 0", async () => {
    const res = await request(app).get("/api/music/search?q=hello&limit=20&offset=-5");
    expect(res.status).toBe(200);
    expect(netease.search).toHaveBeenCalledWith("hello", 20, 0);
  });
});

describe("music router provider gating (enabledProviders) + jellyfin endpoints", () => {
  function jellyfinFake(): MusicProvider {
    return {
      platform: "jellyfin",
      search: vi.fn().mockResolvedValue(empty),
      getQuality: vi.fn().mockReturnValue("direct"),
      getLatestAlbums: vi
        .fn()
        .mockResolvedValue([{ id: "a1", name: "Album", platform: "jellyfin" }]),
      getFavoriteSongs: vi.fn().mockResolvedValue([]),
    } as unknown as MusicProvider;
  }

  function mount(config: BotConfig) {
    const netease = fakeProvider("netease");
    const jellyfin = jellyfinFake();
    const router = createMusicRouter(
      netease,
      fakeProvider("qq"),
      fakeProvider("bilibili"),
      pino({ level: "silent" }),
      undefined,
      config,
      fakeProvider("kugou"),
      fakeProvider("spotify"),
      jellyfin,
    );
    const app = express();
    app.use("/api/music", router);
    return { app, netease, jellyfin };
  }

  it("routes a platform-less /search to the default platform (netease)", async () => {
    const { app, netease, jellyfin } = mount(getDefaultConfig());
    const res = await request(app).get("/api/music/search?q=hello");
    expect(res.status).toBe(200);
    expect(netease.search).toHaveBeenCalledWith("hello", 20, 0);
    expect(jellyfin.search).not.toHaveBeenCalled();
  });

  it("rejects a disabled platform with 400 without calling its provider", async () => {
    // Default config leaves jellyfin (opt-in) disabled.
    const { app, jellyfin } = mount(getDefaultConfig());
    const res = await request(app).get("/api/music/search?q=hello&platform=jellyfin");
    expect(res.status).toBe(400);
    expect(jellyfin.search).not.toHaveBeenCalled();
  });

  it("allows an explicitly enabled jellyfin platform", async () => {
    const config = getDefaultConfig();
    config.enabledProviders = [...config.enabledProviders, "jellyfin"];
    const { app, jellyfin } = mount(config);
    const res = await request(app).get("/api/music/search?q=hello&platform=jellyfin");
    expect(res.status).toBe(200);
    expect(jellyfin.search).toHaveBeenCalledWith("hello", 20, 0);
  });

  it("GET /providers reports enabled sources and the default platform", async () => {
    const { app } = mount(getDefaultConfig());
    const res = await request(app).get("/api/music/providers");
    expect(res.status).toBe(200);
    expect(res.body.default).toBe("netease");
    expect(res.body.enabled).toContain("netease");
    expect(res.body.enabled).toContain("local"); // localAudioEnabled defaults on
    expect(res.body.enabled).not.toContain("jellyfin"); // opt-in, off by default
    expect(res.body.enabled).not.toContain("spotify"); // spotify.enabled defaults off
  });

  it("GET /providers reports a configured defaultPlatform override (#126)", async () => {
    const config = getDefaultConfig();
    config.defaultPlatform = "qq"; // operator prefers QQ over the priority order
    const { app } = mount(config);
    const res = await request(app).get("/api/music/providers");
    expect(res.status).toBe(200);
    expect(res.body.default).toBe("qq");
  });

  it("routes a platform-less /search to the configured defaultPlatform (#126)", async () => {
    const config = getDefaultConfig();
    config.defaultPlatform = "bilibili";
    const { app, netease } = mount(config);
    const res = await request(app).get("/api/music/search?q=hello");
    expect(res.status).toBe(200);
    // Default is now bilibili, so the netease provider must NOT be hit.
    expect(netease.search).not.toHaveBeenCalled();
  });

  /** Default config plus the opt-in jellyfin source enabled. */
  function configWithJellyfin() {
    const config = getDefaultConfig();
    config.enabledProviders = [...config.enabledProviders, "jellyfin"];
    return config;
  }

  it("GET /jellyfin/latest-albums returns provider data", async () => {
    const { app, jellyfin } = mount(configWithJellyfin());
    const res = await request(app).get("/api/music/jellyfin/latest-albums?limit=5");
    expect(res.status).toBe(200);
    expect(
      (jellyfin as unknown as { getLatestAlbums: ReturnType<typeof vi.fn> }).getLatestAlbums,
    ).toHaveBeenCalledWith(5);
    expect(res.body.albums).toHaveLength(1);
  });

  it("GET /jellyfin/latest-albums is 400 when jellyfin is disabled (the default)", async () => {
    const { app } = mount(getDefaultConfig());
    const res = await request(app).get("/api/music/jellyfin/latest-albums");
    expect(res.status).toBe(400);
  });

  it("GET /jellyfin/favorites denies unauthenticated/guest access", async () => {
    const { app } = mount(configWithJellyfin());
    const res = await request(app).get("/api/music/jellyfin/favorites");
    expect(res.status).toBe(401);
  });
});

it("exposes Subsonic search, artists, covers and recent albums only when enabled", async () => {
  const config = getDefaultConfig();
  const artist = { id: "artist/一", name: "Artist", platform: "subsonic", avatarUrl: "" };
  const song = { id: "track-1", platform: "subsonic", coverUrl: "/api/music/subsonic/cover?id=track-1" };
  const album = { id: "album/1", name: "Album", artist: "Artist", songCount: 1, platform: "subsonic", coverUrl: song.coverUrl };
  const latestAlbums = "/api/music/subsonic/latest-albums";
  const subsonic = Object.assign(fakeProvider("subsonic"), {
    getCover: vi.fn().mockResolvedValue({ data: Buffer.from("cover"), contentType: "image/png" }),
    getArtistDetail: vi.fn().mockResolvedValue(artist),
    getArtistSongs: vi.fn().mockResolvedValue([song]),
    getArtistAlbums: vi.fn().mockResolvedValue([]),
    getLatestAlbums: vi.fn().mockResolvedValue([album]),
  });
  vi.mocked(subsonic.search).mockResolvedValue({ ...empty, songs: [song], artists: [artist] } as SearchResult);
  const app = express();
  app.use("/api/music", createMusicRouter(
    fakeProvider("netease"), fakeProvider("qq"), fakeProvider("bilibili"), pino({ level: "silent" }),
    undefined, config, undefined, undefined, undefined, undefined, undefined, undefined, subsonic,
  ));

  const disabled = await request(app).get("/api/music/providers").expect(200);
  expect(disabled.body.enabled).not.toContain("subsonic");
  await request(app).get("/api/music/search?q=hello&platform=subsonic").expect(400);
  const artistUrl = `/api/music/artist/${encodeURIComponent(artist.id)}?platform=subsonic`;
  await request(app).get(artistUrl).expect(400);
  await request(app).get(song.coverUrl).expect(400);
  await request(app).get(latestAlbums).expect(400);
  await request(app).get("/api/music/search/all?q=hello").expect(200);
  expect(subsonic.search).not.toHaveBeenCalled();
  expect(subsonic.getArtistDetail).not.toHaveBeenCalled();
  expect(subsonic.getCover).not.toHaveBeenCalled();
  expect(subsonic.getLatestAlbums).not.toHaveBeenCalled();

  config.enabledProviders = ["subsonic"];
  await request(app).get("/api/music/providers").expect(200, { enabled: ["subsonic", "local"], default: "subsonic" });
  await request(app).get("/api/music/search/all?q=hello").expect(200, { songs: [song], albums: [], playlists: [], artists: [artist] });
  await request(app).get(artistUrl).expect(200, { artist, songs: [song], albums: [] });
  expect(subsonic.getArtistDetail).toHaveBeenCalledWith(artist.id);
  await request(app).get(song.coverUrl).expect("Content-Type", /image\/png/).expect(200);
  expect(subsonic.getCover).toHaveBeenCalledWith("track-1");
  await request(app).get(`${latestAlbums}?limit=5`).expect(200, { albums: [album] });
  expect(subsonic.getLatestAlbums).toHaveBeenLastCalledWith(5);
  await request(app).get(`${latestAlbums}?limit=-5`).expect(200, { albums: [album] });
  expect(subsonic.getLatestAlbums).toHaveBeenLastCalledWith(undefined);
});

describe("music router POST /quality — persistence (#125)", () => {
  let tmpDir: string;
  let configPath: string;
  let config: BotConfig;
  let botDb: BotDatabase;
  let app: express.Express;
  let cookie: string;
  let providers: Record<string, MusicProvider>;
  let subsonic: SubsonicProvider;

  /** A provider whose in-memory quality is settable and readable, like the real
   *  ones. */
  function qualityProvider(platform: MusicProvider["platform"], initial: string): MusicProvider {
    let q = initial;
    return {
      platform,
      search: vi.fn().mockResolvedValue(empty),
      getQuality: vi.fn(() => q),
      setQuality: vi.fn((v: string) => { q = v; }),
    } as unknown as MusicProvider;
  }

  /** Jellyfin only accepts its own tiers (mirrors the real provider), so a
   *  broadcast of a foreign value is ignored — proving the snapshot captures each
   *  provider's ACTUAL post-apply state, not just the request value. */
  function jellyfinQualityProvider(): MusicProvider {
    let q = "direct";
    const tiers = new Set(["direct", "320", "192", "128"]);
    return {
      platform: "jellyfin",
      search: vi.fn().mockResolvedValue(empty),
      getQuality: vi.fn(() => q),
      setQuality: vi.fn((v: string) => { if (tiers.has(v)) q = v; }),
    } as unknown as MusicProvider;
  }

  beforeEach(async () => {
    botDb = createDatabase(":memory:");
    const users = createUserStore(botDb.db);
    const sessions = createSessionStore(botDb.db);
    const admin = await users.createUser("admin", "pw-admin", "admin");
    cookie = `${SESSION_COOKIE_NAME}=${sessions.createSession(admin.id).token}`;

    tmpDir = mkdtempSync(join(tmpdir(), "musicquality-"));
    configPath = join(tmpDir, "config.json");
    config = getDefaultConfig();
    subsonic = new SubsonicProvider(config.subsonic);

    providers = {
      netease: qualityProvider("netease", "exhigh"),
      qq: qualityProvider("qq", "exhigh"),
      bilibili: qualityProvider("bilibili", "high"),
      kugou: qualityProvider("kugou", "128"),
      jellyfin: jellyfinQualityProvider(),
    };

    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use("/api", createRequireAuth(sessions, createPermissionStore(botDb.db), () => getDefaultConfig().guestMode));
    app.use(
      "/api/music",
      createMusicRouter(
        providers.netease, providers.qq, providers.bilibili, pino({ level: "silent" }),
        undefined, config, providers.kugou, undefined, providers.jellyfin, configPath,
        undefined, undefined, subsonic,
      ),
    );
  });

  afterEach(() => {
    botDb.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("persists a platform-specific quality change to config.json", async () => {
    const res = await request(app)
      .post("/api/music/quality")
      .set("Cookie", cookie)
      .send({ platform: "netease", quality: "lossless" });
    expect(res.status).toBe(200);
    expect(providers.netease.setQuality).toHaveBeenCalledWith("lossless");
    // in-memory config mutated
    expect(config.audioQuality.netease).toBe("lossless");
    // written to disk + reload reflects it (survives a restart)
    const onDisk = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(onDisk.audioQuality.netease).toBe("lossless");
    expect(loadConfig(configPath).audioQuality.netease).toBe("lossless");
  });

  it("rejects an invalid Subsonic quality without applying or persisting it", async () => {
    config.enabledProviders.push("subsonic");
    const previous = { ...config.audioQuality };
    await request(app)
      .post("/api/music/quality")
      .set("Cookie", cookie)
      .send({ platform: "subsonic", quality: "128" })
      .expect(400, { error: "无效的 Subsonic 音质选项" });
    for (const provider of Object.values(providers)) expect(provider.setQuality).not.toHaveBeenCalled();
    expect(config.audioQuality).toEqual(previous);
    expect(existsSync(configPath)).toBe(false);
  });

  it("sets, persists and reads the Subsonic-specific quality", async () => {
    await request(app).post("/api/music/quality").set("Cookie", cookie)
      .send({ platform: "subsonic", quality: "higher" }).expect(400);
    expect(subsonic.getQuality()).toBe("direct");
    config.enabledProviders.push("subsonic");
    await request(app).post("/api/music/quality").set("Cookie", cookie)
      .send({ platform: "subsonic", quality: "higher" }).expect(200, { success: true, quality: "higher" });
    expect(subsonic.getQuality()).toBe("higher");
    expect(loadConfig(configPath).audioQuality.subsonic).toBe("higher");
    const response = await request(app).get("/api/music/quality").set("Cookie", cookie).expect(200);
    expect(response.body.subsonic).toBe("higher");
    for (const provider of Object.values(providers)) expect(provider.setQuality).not.toHaveBeenCalled();
  });

  it("snapshots each provider's post-apply quality on a broadcast change", async () => {
    const res = await request(app)
      .post("/api/music/quality")
      .set("Cookie", cookie)
      .send({ quality: "320" });
    expect(res.status).toBe(200);
    // Broadcast reached every provider…
    expect(providers.netease.setQuality).toHaveBeenCalledWith("320");
    expect(providers.jellyfin.setQuality).toHaveBeenCalledWith("320");
    // …and the snapshot reflects what each one actually accepted. Jellyfin's
    // "320" is a valid tier here, so it takes; a foreign value would be ignored.
    expect(config.audioQuality).toEqual({
      netease: "320",
      qq: "320",
      bilibili: "320",
      kugou: "320",
      jellyfin: "320",
      subsonic: "direct",
    });
  });

  it("preserves private library quality when changing online source quality", async () => {
    config.enabledProviders.push("subsonic");
    const res = await request(app)
      .post("/api/music/quality")
      .set("Cookie", cookie)
      .send({ quality: "lossless" });
    expect(res.status).toBe(200);
    // jellyfin rejects the NetEase-style value → stays at its default tier.
    expect(config.audioQuality.jellyfin).toBe("direct");
    expect(config.audioQuality.netease).toBe("lossless");
    expect(config.audioQuality.subsonic).toBe("direct");
    expect(subsonic.getQuality()).toBe("direct");
  });
});

// #149: video containers must survive the transport layer. Before this the
// express.raw type filter only matched audio/*, video/webm and
// application/octet-stream, so a browser-sent video/mp4 body was never parsed
// and the handler answered 400 "raw audio body is required".
describe("music router POST /local/upload — content types and size cap (#149)", () => {
  let app: express.Express;
  let botDb: BotDatabase;
  let cookie: string;
  let uploadAudio: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    botDb = createDatabase(":memory:");
    const users = createUserStore(botDb.db);
    const sessions = createSessionStore(botDb.db);
    const admin = await users.createUser("admin", "pw-admin", "admin");
    cookie = `${SESSION_COOKIE_NAME}=${sessions.createSession(admin.id).token}`;

    uploadAudio = vi.fn(async (input: { originalName: string }) => ({
      id: "local-1", name: input.originalName, artist: "本地上传", album: "本地音乐",
      duration: 1, coverUrl: "", platform: "local",
    }));
    const local = { platform: "local", search: vi.fn().mockResolvedValue(empty), uploadAudio } as unknown as MusicProvider;

    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use("/api", createRequireAuth(sessions, createPermissionStore(botDb.db), () => getDefaultConfig().guestMode));
    app.use("/api/music", createMusicRouter(
      fakeProvider("netease"), fakeProvider("qq"), fakeProvider("bilibili"),
      pino({ level: "silent" }), local, getDefaultConfig(),
    ));
  });

  afterEach(() => botDb.close());

  const post = (contentType: string, body: Buffer, name = "clip.mp4") =>
    request(app)
      .post("/api/music/local/upload")
      .set("Cookie", cookie)
      .set("Content-Type", contentType)
      .set("X-Filename", encodeURIComponent(name))
      .send(body);

  it("accepts the video MIME types browsers actually send", async () => {
    // These are what Chrome/Firefox put on a File for .mp4/.mov/.avi/.mkv.
    for (const ct of ["video/mp4", "video/quicktime", "video/x-msvideo", "video/x-matroska", "video/webm"]) {
      uploadAudio.mockClear();
      const res = await post(ct, Buffer.from("fake video bytes"));
      expect(res.status, `content-type ${ct}`).toBe(200);
      expect(uploadAudio).toHaveBeenCalledOnce();
      expect(res.body.song.platform).toBe("local");
    }
  });

  it("still accepts audio and octet-stream bodies", async () => {
    for (const ct of ["audio/mpeg", "audio/flac", "application/octet-stream"]) {
      uploadAudio.mockClear();
      const res = await post(ct, Buffer.from("fake audio"), "tune.mp3");
      expect(res.status, `content-type ${ct}`).toBe(200);
      expect(uploadAudio).toHaveBeenCalledOnce();
    }
  });

  it("passes the decoded filename and the content type through to the provider", async () => {
    await post("video/mp4", Buffer.from("bytes"), "我的 视频.mp4");
    expect(uploadAudio).toHaveBeenCalledWith(
      expect.objectContaining({ originalName: "我的 视频.mp4", mimeType: "video/mp4" }),
    );
  });

  it("surfaces a provider rejection as a 400 with its message", async () => {
    uploadAudio.mockRejectedValueOnce(new Error("这个视频里没有音轨，无法播放"));
    const res = await post("video/mp4", Buffer.from("bytes"));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("这个视频里没有音轨，无法播放");
  });

  it("requires authentication", async () => {
    const res = await request(app)
      .post("/api/music/local/upload")
      .set("Content-Type", "video/mp4")
      .send(Buffer.from("bytes"));
    expect(res.status).toBe(401);
  });

  it("rejects an oversize body as JSON, not an HTML stack trace", async () => {
    // Same middleware the route mounts, built with a small limit so the test
    // does not have to allocate half a gigabyte to reach the cap.
    const tiny = express();
    const reached = vi.fn();
    tiny.post("/u", createLocalUploadBody("1kb"), (_req, res) => { reached(); res.json({ ok: true }); });

    const res = await request(tiny)
      .post("/u")
      .set("Content-Type", "video/mp4")
      .send(Buffer.alloc(4096, 1));

    expect(res.status).toBe(413);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body.error).toContain("文件太大");
    // The HTML default handler leaked absolute server paths and a stack.
    expect(res.text).not.toMatch(/node_modules|<\/pre>|at read/);
    expect(reached).not.toHaveBeenCalled();
  });

  it("lets a body under the cap through the same middleware", async () => {
    const tiny = express();
    tiny.post("/u", createLocalUploadBody("1kb"), (req, res) => {
      res.json({ bytes: (req.body as Buffer).length });
    });
    const res = await request(tiny)
      .post("/u")
      .set("Content-Type", "video/mp4")
      .send(Buffer.alloc(512, 1));
    expect(res.status).toBe(200);
    expect(res.body.bytes).toBe(512);
  });

  it("rejects local uploads when the feature is switched off", async () => {
    const off = getDefaultConfig();
    off.localAudioEnabled = false;
    const users = createUserStore(botDb.db);
    const sessions = createSessionStore(botDb.db);
    const a2 = await users.createUser("admin2", "pw-admin2", "admin");
    const c2 = `${SESSION_COOKIE_NAME}=${sessions.createSession(a2.id).token}`;
    const app2 = express();
    app2.use(cookieParser());
    app2.use("/api", createRequireAuth(sessions, createPermissionStore(botDb.db), () => getDefaultConfig().guestMode));
    app2.use("/api/music", createMusicRouter(
      fakeProvider("netease"), fakeProvider("qq"), fakeProvider("bilibili"),
      pino({ level: "silent" }),
      { platform: "local", search: vi.fn(), uploadAudio } as unknown as MusicProvider, off,
    ));
    const res = await request(app2)
      .post("/api/music/local/upload")
      .set("Cookie", c2)
      .set("Content-Type", "video/mp4")
      .send(Buffer.from("bytes"));
    expect(res.status).toBe(403);
    expect(uploadAudio).not.toHaveBeenCalled();
  });
});

describe("music router GET /bilibili/parts", () => {
  it("returns 400 when bvid is missing", async () => {
    const router = createMusicRouter(
      fakeProvider("netease"),
      fakeProvider("qq"),
      fakeProvider("bilibili"),
      pino({ level: "silent" })
    );
    const app = express();
    app.use("/api/music", router);

    const res = await request(app).get("/api/music/bilibili/parts");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("bvid is required");
  });

  it("returns parts from bilibili provider when available", async () => {
    const mockBilibili = {
      platform: "bilibili" as const,
      search: vi.fn(),
      getVideoParts: vi.fn().mockResolvedValue({
        bvid: "BV1test",
        title: "多P视频测试",
        parts: [
          { part: 1, cid: 101, title: "P1", duration: 100 },
          { part: 2, cid: 102, title: "P2", duration: 200 },
        ],
      }),
    };
    const router = createMusicRouter(
      fakeProvider("netease"),
      fakeProvider("qq"),
      mockBilibili as unknown as MusicProvider,
      pino({ level: "silent" })
    );
    const app = express();
    app.use("/api/music", router);

    const res = await request(app).get("/api/music/bilibili/parts?bvid=BV1test");
    expect(res.status).toBe(200);
    expect(res.body.bvid).toBe("BV1test");
    expect(res.body.parts).toHaveLength(2);
    expect(mockBilibili.getVideoParts).toHaveBeenCalledWith("BV1test");
  });

  it("returns 404 when getVideoParts returns null", async () => {
    const mockBilibili = {
      platform: "bilibili" as const,
      search: vi.fn(),
      getVideoParts: vi.fn().mockResolvedValue(null),
    };
    const router = createMusicRouter(
      fakeProvider("netease"),
      fakeProvider("qq"),
      mockBilibili as unknown as MusicProvider,
      pino({ level: "silent" })
    );
    const app = express();
    app.use("/api/music", router);

    const res = await request(app).get("/api/music/bilibili/parts?bvid=BV1notfound");
    expect(res.status).toBe(404);
  });
});

describe("music router POST /song/like & POST /playlist/add-song", () => {
  let app: express.Express;
  let botDb: BotDatabase;
  let adminCookie: string;
  let guestCookie: string;
  let neteaseProvider: any;
  let qqProvider: any;
  let bilibiliProvider: any;

  beforeEach(async () => {
    botDb = createDatabase(":memory:");
    const users = createUserStore(botDb.db);
    const sessions = createSessionStore(botDb.db);
    const perms = createPermissionStore(botDb.db);

    const admin = await users.createUser("admin", "pw-admin", "admin");
    adminCookie = `${SESSION_COOKIE_NAME}=${sessions.createSession(admin.id).token}`;

    const guestUser = await users.createUser("guest_role", "pw-guest", "guest");
    guestCookie = `${SESSION_COOKIE_NAME}=${sessions.createSession(guestUser.id).token}`;

    botDb.setUserCookie(admin.id, "netease", "MUSIC_U=fake_netease_token");
    botDb.setUserCookie(admin.id, "qq", "uin=12345; qm_keyst=fake_qq_token");

    neteaseProvider = {
      platform: "netease",
      search: vi.fn(),
      likeSong: vi.fn().mockResolvedValue(true),
      addSongToPlaylist: vi.fn().mockResolvedValue(true),
    };
    qqProvider = {
      platform: "qq",
      search: vi.fn(),
      likeSong: vi.fn().mockResolvedValue(true),
      addSongToPlaylist: vi.fn().mockResolvedValue(true),
    };
    bilibiliProvider = {
      platform: "bilibili",
      search: vi.fn(),
      // Does not implement likeSong or addSongToPlaylist
    };

    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use(
      "/api",
      createRequireAuth(sessions, perms, () => ({
        ...getDefaultConfig().guestMode,
        enabled: true,
      })),
    );
    app.use(
      "/api/music",
      createMusicRouter(
        neteaseProvider,
        qqProvider,
        bilibiliProvider,
        pino({ level: "silent" }),
        undefined,
        getDefaultConfig(),
        undefined,
        undefined,
        undefined,
        undefined,
        botDb,
      ),
    );
  });

  afterEach(() => {
    botDb.close();
  });

  it("denies unauthenticated request with 401", async () => {
    const res = await request(app)
      .post("/api/music/song/like")
      .send({ platform: "netease", songId: "12345", like: true });
    expect(res.status).toBe(401);
  });

  it("blocks guest user from calling /song/like", async () => {
    const res = await request(app)
      .post("/api/music/song/like")
      .set("Cookie", guestCookie)
      .send({ platform: "netease", songId: "12345", like: true });
    expect(res.status).toBe(403);
  });

  it("blocks guest user from calling /playlist/add-song", async () => {
    const res = await request(app)
      .post("/api/music/playlist/add-song")
      .set("Cookie", guestCookie)
      .send({ platform: "netease", playlistId: "pl-1", songId: "12345" });
    expect(res.status).toBe(403);
  });

  it("validates missing songId in /song/like", async () => {
    const res = await request(app)
      .post("/api/music/song/like")
      .set("Cookie", adminCookie)
      .send({ platform: "netease" });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("songId is required");
  });

  it("validates missing playlistId or songId in /playlist/add-song", async () => {
    const res1 = await request(app)
      .post("/api/music/playlist/add-song")
      .set("Cookie", adminCookie)
      .send({ platform: "netease", songId: "12345" });
    expect(res1.status).toBe(400);
    expect(res1.body.error).toBe("playlistId is required");

    const res2 = await request(app)
      .post("/api/music/playlist/add-song")
      .set("Cookie", adminCookie)
      .send({ platform: "netease", playlistId: "pl-1" });
    expect(res2.status).toBe(400);
    expect(res2.body.error).toBe("songId is required");
  });

  it("returns 501 if provider does not support likeSong or addSongToPlaylist", async () => {
    const likeRes = await request(app)
      .post("/api/music/song/like")
      .set("Cookie", adminCookie)
      .send({ platform: "bilibili", songId: "BV123" });
    expect(likeRes.status).toBe(501);

    const addRes = await request(app)
      .post("/api/music/playlist/add-song")
      .set("Cookie", adminCookie)
      .send({ platform: "bilibili", playlistId: "fav", songId: "BV123" });
    expect(addRes.status).toBe(501);
  });

  it("successfully likes song with user cookie", async () => {
    const res = await request(app)
      .post("/api/music/song/like")
      .set("Cookie", adminCookie)
      .send({ platform: "netease", songId: "song-999", like: true });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(neteaseProvider.likeSong).toHaveBeenCalledWith(
      "song-999",
      true,
      "MUSIC_U=fake_netease_token",
    );
  });

  it("successfully unlikes song", async () => {
    const res = await request(app)
      .post("/api/music/song/like")
      .set("Cookie", adminCookie)
      .send({ platform: "netease", songId: "song-999", like: false });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(neteaseProvider.likeSong).toHaveBeenCalledWith(
      "song-999",
      false,
      "MUSIC_U=fake_netease_token",
    );
  });

  it("successfully adds song to playlist with user cookie", async () => {
    const res = await request(app)
      .post("/api/music/playlist/add-song")
      .set("Cookie", adminCookie)
      .send({ platform: "qq", playlistId: "pl-100", songId: "001song" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(qqProvider.addSongToPlaylist).toHaveBeenCalledWith(
      "pl-100",
      "001song",
      "uin=12345; qm_keyst=fake_qq_token",
    );
  });

  it("returns 502 when provider operation fails", async () => {
    neteaseProvider.likeSong.mockResolvedValueOnce(false);
    const res = await request(app)
      .post("/api/music/song/like")
      .set("Cookie", adminCookie)
      .send({ platform: "netease", songId: "song-fail", like: true });

    expect(res.status).toBe(502);
    expect(res.body.error).toContain("操作失败");
  });
});

describe("music router GET /artist/:id", () => {
  function artistProvider(overrides: Record<string, unknown> = {}): MusicProvider {
    return {
      platform: "netease",
      search: vi.fn().mockResolvedValue(empty),
      getArtistDetail: vi.fn().mockResolvedValue({
        id: "6452",
        name: "Adele",
        avatarUrl: "http://p/1.jpg",
        platform: "netease",
        description: "English singer",
      }),
      getArtistSongs: vi.fn().mockResolvedValue([
        { id: "1", name: "Hello", artist: "Adele", album: "25", duration: 295, coverUrl: "c", platform: "netease" },
      ]),
      getArtistAlbums: vi.fn().mockResolvedValue([
        { id: "a1", name: "25", artist: "Adele", coverUrl: "c", songCount: 11, platform: "netease" },
      ]),
      ...overrides,
    } as unknown as MusicProvider;
  }

  function mount(netease: MusicProvider, qq: MusicProvider = fakeProvider("qq")) {
    const app = express();
    app.use("/api/music", createMusicRouter(netease, qq, fakeProvider("bilibili"), pino({ level: "silent" })));
    return app;
  }

  it("returns artist detail, hot songs and albums for the requested platform", async () => {
    const netease = artistProvider();
    const res = await request(mount(netease)).get("/api/music/artist/6452?platform=netease");

    expect(res.status).toBe(200);
    expect(res.body.artist).toMatchObject({ id: "6452", name: "Adele", description: "English singer" });
    expect(res.body.songs).toHaveLength(1);
    expect(res.body.albums).toHaveLength(1);
    expect(netease.getArtistDetail).toHaveBeenCalledWith("6452");
    expect(netease.getArtistSongs).toHaveBeenCalledWith("6452");
    expect(netease.getArtistAlbums).toHaveBeenCalledWith("6452");
  });

  it("routes to the QQ provider when platform=qq", async () => {
    const qq = artistProvider({ platform: "qq" });
    const res = await request(mount(fakeProvider("netease"), qq)).get("/api/music/artist/abc?platform=qq");

    expect(res.status).toBe(200);
    expect(qq.getArtistDetail).toHaveBeenCalledWith("abc");
  });

  it("404s when the provider has no such artist", async () => {
    const netease = artistProvider({ getArtistDetail: vi.fn().mockResolvedValue(null) });
    const res = await request(mount(netease)).get("/api/music/artist/999");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Artist not found");
  });

  it("501s when the provider does not support artists at all", async () => {
    const res = await request(mount(fakeProvider("netease"))).get("/api/music/artist/1");
    expect(res.status).toBe(501);
    expect(res.body.error).toBe("Not supported by this provider");
  });

  it("degrades each leg independently — a failing songs/albums call still returns the hero", async () => {
    const netease = artistProvider({
      getArtistSongs: vi.fn().mockRejectedValue(new Error("boom")),
      getArtistAlbums: vi.fn().mockRejectedValue(new Error("boom")),
    });
    const res = await request(mount(netease)).get("/api/music/artist/6452");

    expect(res.status).toBe(200);
    expect(res.body.artist.name).toBe("Adele");
    expect(res.body.songs).toEqual([]);
    expect(res.body.albums).toEqual([]);
  });

  it("tolerates a provider that only implements getArtistDetail", async () => {
    const netease = artistProvider({ getArtistSongs: undefined, getArtistAlbums: undefined });
    const res = await request(mount(netease)).get("/api/music/artist/6452");

    expect(res.status).toBe(200);
    expect(res.body.songs).toEqual([]);
    expect(res.body.albums).toEqual([]);
  });
});

describe("music router GET /search/all artist aggregation", () => {
  function searchProvider(platform: MusicProvider["platform"], artists: unknown[]): MusicProvider {
    return {
      platform,
      search: vi.fn().mockResolvedValue({ ...empty, artists }),
    } as unknown as MusicProvider;
  }

  it("merges artists from netease and qq and ignores sources without artists", async () => {
    const app = express();
    app.use(
      "/api/music",
      createMusicRouter(
        searchProvider("netease", [{ id: "1", name: "N", avatarUrl: "", platform: "netease" }]),
        searchProvider("qq", [{ id: "2", name: "Q", avatarUrl: "", platform: "qq" }]),
        fakeProvider("bilibili"),
        pino({ level: "silent" })
      )
    );

    const res = await request(app).get("/api/music/search/all?q=adele");
    expect(res.status).toBe(200);
    expect(res.body.artists).toEqual([
      { id: "1", name: "N", avatarUrl: "", platform: "netease" },
      { id: "2", name: "Q", avatarUrl: "", platform: "qq" },
    ]);
  });
});

describe("music router GET /recommend/playlists user cookies", () => {
  it("passes user cookie from db to provider.getRecommendPlaylists when logged in", async () => {
    const netease = {
      platform: "netease",
      getRecommendPlaylists: vi.fn().mockResolvedValue([]),
    } as unknown as MusicProvider;
    const db = {
      getUserCookie: vi.fn().mockReturnValue("MUSIC_U=my_user_cookie"),
    } as unknown as BotDatabase;

    const router = createMusicRouter(
      netease,
      fakeProvider("qq"),
      fakeProvider("bilibili"),
      pino({ level: "silent" }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      db
    );

    const app = express();
    app.use((req, _res, next) => {
      (req as any).user = { id: "user-123" };
      next();
    });
    app.use("/api/music", router);

    const res = await request(app).get("/api/music/recommend/playlists?platform=netease");
    expect(res.status).toBe(200);
    expect(db.getUserCookie).toHaveBeenCalledWith("user-123", "netease");
    expect(netease.getRecommendPlaylists).toHaveBeenCalledWith("MUSIC_U=my_user_cookie");
  });

  it("passes undefined to provider.getRecommendPlaylists when unauthenticated", async () => {
    const netease = {
      platform: "netease",
      getRecommendPlaylists: vi.fn().mockResolvedValue([]),
    } as unknown as MusicProvider;

    const router = createMusicRouter(
      netease,
      fakeProvider("qq"),
      fakeProvider("bilibili"),
      pino({ level: "silent" })
    );

    const app = express();
    app.use("/api/music", router);

    const res = await request(app).get("/api/music/recommend/playlists?platform=netease");
    expect(res.status).toBe(200);
    expect(netease.getRecommendPlaylists).toHaveBeenCalledWith(undefined);
  });
});

describe("music router download endpoints", () => {
  let upstreamServer: http.Server | null = null;
  let upstreamUrl = "";
  const audioPayload = Buffer.from("fLaC-test-stream-bytes-hello-world");
  let onSlowStart: (() => void) | null = null;
  let releaseSlow: (() => void) | null = null;

  beforeEach(async () => {
    onSlowStart = null;
    releaseSlow = null;
    upstreamServer = http.createServer((req, res) => {
      if (req.url?.includes("slow")) {
        res.writeHead(200, { "Content-Type": "audio/mpeg", "Content-Length": "1024" });
        releaseSlow = () => {
          if (!res.destroyed) res.end(Buffer.alloc(1024, 0x61));
        };
        onSlowStart?.();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "audio/flac",
        "Content-Length": String(audioPayload.length),
      });
      res.end(audioPayload);
    });
    await new Promise<void>((resolve) => upstreamServer!.listen(0, "127.0.0.1", () => resolve()));
    const addr = upstreamServer.address() as { port: number };
    upstreamUrl = `http://127.0.0.1:${addr.port}/song.flac`;
  });

  afterEach(async () => {
    if (upstreamServer) {
      await new Promise<void>((resolve) => upstreamServer!.close(() => resolve()));
      upstreamServer = null;
    }
  });

  function mountDownloadApp(options: {
    config?: BotConfig;
    user?: { id: string; username: string; role: "admin" | "member" | "guest"; capabilities?: Set<string> };
    netease?: Partial<MusicProvider>;
    qq?: Partial<MusicProvider>;
    kugou?: Partial<MusicProvider>;
  } = {}) {
    const cfg = options.config ?? {
      ...getDefaultConfig(),
      musicDownload: { enabled: true, maxConcurrent: 2, rateLimitKbps: 0 },
    };
    const netease: MusicProvider = {
      platform: "netease",
      getQuality: () => "exhigh",
      getSongUrl: vi.fn().mockResolvedValue({ url: upstreamUrl }),
      getSongDetail: vi.fn().mockResolvedValue({ id: "1", name: "晴天", artist: "周杰伦", album: "", duration: 269, coverUrl: "", platform: "netease" }),
      ...options.netease,
    } as unknown as MusicProvider;
    const qq: MusicProvider = {
      platform: "qq",
      getQuality: () => "exhigh",
      getSongUrl: vi.fn().mockResolvedValue({ url: upstreamUrl }),
      getSongDetail: vi.fn().mockResolvedValue({ id: "2", name: "稻香", artist: "周杰伦", album: "", duration: 220, coverUrl: "", platform: "qq" }),
      ...options.qq,
    } as unknown as MusicProvider;
    const kugou: MusicProvider = {
      platform: "kugou",
      getQuality: () => "128",
      getSongUrl: vi.fn().mockResolvedValue({ url: upstreamUrl }),
      getSongDetail: vi.fn().mockResolvedValue({ id: "h|1|2", name: "未知歌曲", artist: "未知歌手", album: "", duration: 0, coverUrl: "", platform: "kugou" }),
      ...options.kugou,
    } as unknown as MusicProvider;

    const router = createMusicRouter(
      netease,
      qq,
      fakeProvider("bilibili"),
      pino({ level: "silent" }),
      fakeProvider("local"),
      cfg,
      kugou,
      fakeProvider("spotify"),
      fakeProvider("jellyfin"),
    );

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).user = options.user ?? {
        id: "u1",
        username: "alice",
        role: "member",
        capabilities: new Set(["music.download"]),
      };
      next();
    });
    app.use("/api/music", router);
    return { app, netease, qq, kugou, cfg };
  }

  it("rejects prepare and direct download with 403 when musicDownload is disabled", async () => {
    const cfg = getDefaultConfig(); // enabled: false by default
    const { app } = mountDownloadApp({ config: cfg });
    const prep = await request(app).post("/api/music/download/prepare").send({ platform: "netease", id: "1" });
    expect(prep.status).toBe(403);
    const direct = await request(app).get("/api/music/download?platform=netease&id=1");
    expect(direct.status).toBe(403);
  });

  it("rejects unsupported platforms and disabled enabledProviders with 400", async () => {
    const { app } = mountDownloadApp();
    for (const p of ["bilibili", "youtube", "jellyfin", "local", "spotify"]) {
      const res = await request(app).post("/api/music/download/prepare").send({ platform: p, id: "1" });
      expect(res.status).toBe(400);
    }

    const cfg = getDefaultConfig();
    cfg.musicDownload.enabled = true;
    cfg.enabledProviders = ["netease"]; // qq disabled
    const { app: gatedApp } = mountDownloadApp({ config: cfg });
    const qqRes = await request(gatedApp).post("/api/music/download/prepare").send({ platform: "qq", id: "1" });
    expect(qqRes.status).toBe(400);
  });

  it("rejects invalid quality tiers with 400", async () => {
    const { app } = mountDownloadApp();
    const res = await request(app).post("/api/music/download/prepare").send({
      platform: "netease",
      id: "1",
      quality: "bogus",
    });
    expect(res.status).toBe(400);
  });

  it("strictly blocks trial fragments (trialDuration present) with 403", async () => {
    const { app } = mountDownloadApp({
      netease: {
        getSongUrl: vi.fn().mockResolvedValue({ url: upstreamUrl, trialDuration: 30 }),
      },
    });
    const prep = await request(app).post("/api/music/download/prepare").send({
      platform: "netease",
      id: "1",
      quality: "lossless",
    });
    expect(prep.status).toBe(403);
    expect(prep.body.error).toContain("30");

    const direct = await request(app).get("/api/music/download?platform=netease&id=1");
    expect(direct.status).toBe(403);
  });

  it("returns 404 when provider returns no download URL", async () => {
    const { app } = mountDownloadApp({
      qq: { getSongUrl: vi.fn().mockResolvedValue(null) },
    });
    const res = await request(app).post("/api/music/download/prepare").send({ platform: "qq", id: "2" });
    expect(res.status).toBe(404);
  });

  it("completes prepare -> stream flow with Chinese filename header and rejects reuse/cross-user", async () => {
    let activeUser = {
      id: "u1",
      username: "alice",
      role: "member" as const,
      capabilities: new Set(["music.download"]),
    };
    const cfg = getDefaultConfig();
    cfg.musicDownload = { enabled: true, maxConcurrent: 2, rateLimitKbps: 0 };
    const netease: MusicProvider = {
      platform: "netease",
      getQuality: () => "exhigh",
      getSongUrl: vi.fn().mockResolvedValue({ url: upstreamUrl }),
      getSongDetail: vi.fn().mockResolvedValue({ id: "1", name: "晴天", artist: "周杰伦", album: "", duration: 269, coverUrl: "", platform: "netease" }),
    } as unknown as MusicProvider;

    const router = createMusicRouter(
      netease,
      fakeProvider("qq"),
      fakeProvider("bilibili"),
      pino({ level: "silent" }),
      undefined,
      cfg,
      fakeProvider("kugou"),
    );
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).user = activeUser;
      next();
    });
    app.use("/api/music", router);

    const prep = await request(app).post("/api/music/download/prepare").send({
      platform: "netease",
      id: "1",
      quality: "lossless",
    });
    expect(prep.status).toBe(200);
    expect(prep.body.filename).toBe("周杰伦 - 晴天.flac");
    expect(prep.body.ext).toBe(".flac");
    expect(prep.body.token).toBeTruthy();

    // Another user cannot consume u1's ticket.
    activeUser = { id: "u2", username: "bob", role: "member", capabilities: new Set(["music.download"]) };
    const wrongUserRes = await request(app).get(`/api/music/download/stream/${prep.body.token}`);
    expect(wrongUserRes.status).toBe(404);

    // u1 can consume it once and receives the exact audio stream + RFC 5987 header.
    activeUser = { id: "u1", username: "alice", role: "member", capabilities: new Set(["music.download"]) };
    const streamRes = await request(app)
      .get(`/api/music/download/stream/${prep.body.token}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      });
    expect(streamRes.status).toBe(200);
    expect(streamRes.body).toEqual(audioPayload);
    expect(streamRes.headers["content-disposition"]).toContain(encodeURIComponent("周杰伦 - 晴天.flac"));

    // Ticket is one-time use.
    const reuseRes = await request(app).get(`/api/music/download/stream/${prep.body.token}`);
    expect(reuseRes.status).toBe(404);
  });

  it("supports single-step GET /download and preserves explicit kugou name/artist", async () => {
    const { app } = mountDownloadApp();
    const res = await request(app)
      .get("/api/music/download")
      .query({ platform: "kugou", id: "h|1|2", quality: "jymaster", name: "告白气球", artist: "周杰伦" })
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on("data", (c: Buffer) => chunks.push(c));
        r.on("end", () => cb(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(audioPayload);
    expect(res.headers["content-disposition"]).toContain(encodeURIComponent("周杰伦 - 告白气球.flac"));
  });

  it("returns 429 when maxConcurrent download slots are full", async () => {
    const addr = upstreamServer!.address() as { port: number };
    const slowUrl = `http://127.0.0.1:${addr.port}/slow.mp3`;
    const cfg = getDefaultConfig();
    cfg.musicDownload = { enabled: true, maxConcurrent: 1, rateLimitKbps: 0 };
    const { app } = mountDownloadApp({
      config: cfg,
      netease: { getSongUrl: vi.fn().mockResolvedValue({ url: slowUrl }) },
    });

    const slowStarted = new Promise<void>((resolve) => {
      onSlowStart = resolve;
    });
    const firstPromise = request(app)
      .get("/api/music/download?platform=netease&id=1")
      .then((res) => res);
    await slowStarted;

    const secondRes = await request(app).get("/api/music/download?platform=netease&id=1");
    expect(secondRes.status).toBe(429);

    const prepRes = await request(app).post("/api/music/download/prepare").send({ platform: "netease", id: "1" });
    expect(prepRes.status).toBe(429);

    releaseSlow!();
    const firstRes = await firstPromise;
    expect(firstRes.status).toBe(200);

    // Slot released after completion.
    const afterRes = await request(app).post("/api/music/download/prepare").send({ platform: "netease", id: "1" });
    expect(afterRes.status).toBe(200);
  });
});

describe("music router POST /applemusic/parse-playlist", () => {
  it("returns parsed playlist for valid URL and maps errors cleanly", async () => {
    const { AppleMusicParseError } = await import("../../music/applemusic/index.js");
    const parsePlaylist = vi.fn().mockResolvedValue({
      id: "pl.u-123",
      name: "我的歌单",
      description: "精选",
      coverUrl: "https://img/400x400bb.jpg",
      songCount: 1,
      storefront: "cn",
      scope: "catalog",
      tracks: [
        { id: "1", name: "晴天", artist: "周杰伦", album: "叶惠美", duration: 269, coverUrl: "" },
      ],
    });
    const fakeAmService = { parsePlaylist } as any;
    const router = createMusicRouter(
      fakeProvider("netease"),
      fakeProvider("qq"),
      fakeProvider("bilibili"),
      pino({ level: "silent" }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      fakeAmService,
    );
    const app = express();
    app.use(express.json());
    app.use("/api/music", router);

    // Invalid URL -> 400
    const badRes = await request(app)
      .post("/api/music/applemusic/parse-playlist")
      .send({ url: "https://music.163.com/#/playlist?id=123" });
    expect(badRes.status).toBe(400);

    // Valid URL -> 200
    const okRes = await request(app)
      .post("/api/music/applemusic/parse-playlist")
      .send({ url: "https://music.apple.com/cn/playlist/test/pl.u-123" });
    expect(okRes.status).toBe(200);
    expect(okRes.body.playlist.name).toBe("我的歌单");
    expect(okRes.body.playlist.tracks).toHaveLength(1);

    // Private playlist missing token -> 400
    parsePlaylist.mockRejectedValueOnce(
      new AppleMusicParseError("PRIVATE_TOKEN_REQUIRED", 400, "缺少 Media-User-Token"),
    );
    const privRes = await request(app)
      .post("/api/music/applemusic/parse-playlist")
      .send({ url: "https://music.apple.com/library/playlist/p.Private1" });
    expect(privRes.status).toBe(400);
    expect(privRes.body.code).toBe("PRIVATE_TOKEN_REQUIRED");

    // Upstream failure -> 502
    parsePlaylist.mockRejectedValueOnce(new Error("upstream timeout"));
    const failRes = await request(app)
      .post("/api/music/applemusic/parse-playlist")
      .send({ url: "https://music.apple.com/cn/playlist/test/pl.u-123" });
    expect(failRes.status).toBe(502);
  });
});

describe("music router POST /playlist/parse-url", () => {
  it("parses native NetEase, QQ, Bilibili playlist URLs as well as Apple Music", async () => {
    const netease = {
      platform: "netease",
      getPlaylistDetail: vi.fn().mockResolvedValue({
        id: "2829883282",
        name: "网易云热歌榜",
        description: "每日更新",
        coverUrl: "https://img/ne.jpg",
        songCount: 1,
      }),
      getPlaylistSongs: vi.fn().mockResolvedValue([
        { id: "101", name: "晴天", artist: "周杰伦", album: "叶惠美", duration: 269, coverUrl: "", platform: "netease" },
      ]),
    } as unknown as MusicProvider;
    const qq = {
      platform: "qq",
      getPlaylistDetail: vi.fn().mockResolvedValue(null),
      getPlaylistSongs: vi.fn().mockResolvedValue([
        { id: "q1", name: "稻香", artist: "周杰伦", album: "魔杰座", duration: 223, coverUrl: "https://img/qq.jpg", platform: "qq" },
      ]),
    } as unknown as MusicProvider;
    const bilibili = {
      platform: "bilibili",
      getPlaylistDetail: vi.fn().mockResolvedValue({
        id: "987654",
        name: "B站收藏夹",
        description: "",
        coverUrl: "",
        songCount: 1,
      }),
      getPlaylistSongs: vi.fn().mockResolvedValue([
        { id: "BV1abc", name: "翻唱", artist: "UP主", album: "", duration: 200, coverUrl: "", platform: "bilibili" },
      ]),
      getVideoParts: vi.fn().mockResolvedValue({
        bvid: "BV1xx411c7mD",
        title: "测试合集视频",
        coverUrl: "https://img/bili.jpg",
        artist: "测试UP主",
        parts: [
          { part: 1, cid: 11, title: "第一集", duration: 120 },
          { part: 2, cid: 22, title: "第二集", duration: 180 },
        ],
      }),
      getSongDetail: vi.fn().mockResolvedValue({
        id: "BV1xx411c7mD?p=2",
        name: "测试合集视频 - P2 第二集",
        artist: "测试UP主",
        album: "",
        duration: 180,
        coverUrl: "https://img/bili.jpg",
        platform: "bilibili",
      }),
    } as unknown as MusicProvider;
    const fakeAmService = {
      parsePlaylist: vi.fn().mockResolvedValue({
        id: "pl.u-123",
        name: "AM 歌单",
        description: "",
        coverUrl: "",
        songCount: 1,
        storefront: "cn",
        scope: "catalog",
        tracks: [{ id: "1", name: "七里香", artist: "周杰伦", album: "七里香", duration: 299, coverUrl: "" }],
      }),
      parseUrl: vi.fn().mockResolvedValue({
        id: "1676735354",
        name: "醜奴兒",
        description: "草東沒有派對",
        coverUrl: "",
        songCount: 1,
        storefront: "cn",
        scope: "catalog",
        kind: "album",
        tracks: [{ id: "1676735355", name: "大風吹", artist: "草東沒有派對", album: "醜奴兒", duration: 235, coverUrl: "" }],
      }),
    } as any;

    const router = createMusicRouter(
      netease,
      qq,
      bilibili,
      pino({ level: "silent" }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      fakeAmService,
    );
    const app = express();
    app.use(express.json());
    app.use("/api/music", router);

    const neRes = await request(app)
      .post("/api/music/playlist/parse-url")
      .send({ url: "https://music.163.com/#/playlist?id=2829883282" });
    expect(neRes.status).toBe(200);
    expect(neRes.body.kind).toBe("native");
    expect(neRes.body.platform).toBe("netease");
    expect(neRes.body.playlist.name).toBe("网易云热歌榜");
    expect(neRes.body.playlist.songs).toHaveLength(1);

    // QQ detail missing falls back gracefully to songs
    const qqRes = await request(app)
      .post("/api/music/playlist/parse-url")
      .send({ url: "https://y.qq.com/n/ryqq/playlist/8052190267" });
    expect(qqRes.status).toBe(200);
    expect(qqRes.body.kind).toBe("native");
    expect(qqRes.body.platform).toBe("qq");
    expect(qqRes.body.playlist.coverUrl).toBe("https://img/qq.jpg");

    // Bilibili favlist
    const bRes = await request(app)
      .post("/api/music/playlist/parse-url")
      .send({ url: "https://space.bilibili.com/123/favlist?fid=987654" });
    expect(bRes.status).toBe(200);
    expect(bRes.body.platform).toBe("bilibili");
    expect(bRes.body.playlist.name).toBe("B站收藏夹");

    // Bilibili multi-part video URL -> expands all parts with resourceType: "video"
    const bvRes = await request(app)
      .post("/api/music/playlist/parse-url")
      .send({ url: "https://www.bilibili.com/video/BV1xx411c7mD" });
    expect(bvRes.status).toBe(200);
    expect(bvRes.body.kind).toBe("native");
    expect(bvRes.body.platform).toBe("bilibili");
    expect(bvRes.body.resourceType).toBe("video");
    expect(bvRes.body.playlist.songs).toHaveLength(2);
    expect(bvRes.body.playlist.songs[0].id).toBe("BV1xx411c7mD?p=1");

    // Bilibili video URL with explicit ?p=2 -> returns exact part
    const bvPartRes = await request(app)
      .post("/api/music/playlist/parse-url")
      .send({ url: "https://www.bilibili.com/video/BV1xx411c7mD?p=2" });
    expect(bvPartRes.status).toBe(200);
    expect(bvPartRes.body.resourceType).toBe("video");
    expect(bvPartRes.body.playlist.songs).toHaveLength(1);
    expect(bvPartRes.body.playlist.songs[0].id).toBe("BV1xx411c7mD?p=2");

    // Apple Music
    const amRes = await request(app)
      .post("/api/music/playlist/parse-url")
      .send({ url: "https://music.apple.com/cn/playlist/test/pl.u-123" });
    expect(amRes.status).toBe(200);
    expect(amRes.body.kind).toBe("applemusic");
    expect(amRes.body.resourceType).toBe("playlist");
    expect(amRes.body.playlist.name).toBe("AM 歌单");

    // Apple Music album (?ls)
    const amAlbumRes = await request(app)
      .post("/api/music/playlist/parse-url")
      .send({ url: "https://music.apple.com/cn/album/%E9%86%9C%E5%A5%B4%E5%85%92/1676735354?ls" });
    expect(amAlbumRes.status).toBe(200);
    expect(amAlbumRes.body.kind).toBe("applemusic");
    expect(amAlbumRes.body.resourceType).toBe("album");
    expect(amAlbumRes.body.playlist.name).toBe("醜奴兒");
    expect(amAlbumRes.body.playlist.tracks).toHaveLength(1);

    // Unrecognized link -> 400
    const badRes = await request(app)
      .post("/api/music/playlist/parse-url")
      .send({ url: "https://example.com/hello" });
    expect(badRes.status).toBe(400);
  });
});



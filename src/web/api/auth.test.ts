import { describe, it, expect, vi } from "vitest";
import express from "express";
import request from "supertest";
import pino from "pino";
import type { MusicProvider } from "../../music/provider.js";
import type { QQMusicProvider } from "../../music/qq.js";
import { getDefaultConfig, type JellyfinConfig, type SubsonicConfig } from "../../data/config.js";
import type { SubsonicProvider } from "../../music/subsonic.js";
import { createAuthRouter } from "./auth.js";

function fakeProvider(platform: MusicProvider["platform"]): MusicProvider {
  return { platform } as unknown as MusicProvider;
}

describe("auth router POST /jellyfin/test", () => {
  function mount(
    stored: Partial<JellyfinConfig>,
    user: unknown = { role: "admin" },
  ) {
    const config = getDefaultConfig();
    Object.assign(config.jellyfin, stored);
    const testConnection = vi.fn().mockResolvedValue({ ok: true, serverName: "JF" });
    const jellyfin = { platform: "jellyfin", testConnection } as unknown as MusicProvider;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as { user?: unknown }).user = user; next(); });
    app.use(
      "/api/auth",
      createAuthRouter(
        fakeProvider("netease"), fakeProvider("qq"), fakeProvider("bilibili"),
        pino({ level: "silent" }), undefined, undefined, undefined, jellyfin, config,
      ),
    );
    return { app, testConnection };
  }

  it("fills empty credential fields from the stored config (masked password case)", async () => {
    const { app, testConnection } = mount({
      serverUrl: "https://old.example.com",
      username: "bob",
      password: "stored-pw",
    });
    const res = await request(app)
      .post("/api/auth/jellyfin/test")
      .send({ serverUrl: "https://new.example.com", username: "bob", password: "" });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(testConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        serverUrl: "https://new.example.com",
        username: "bob",
        password: "stored-pw",
      }),
    );
  });

  it("passes freshly entered credentials through", async () => {
    const { app, testConnection } = mount({});
    await request(app).post("/api/auth/jellyfin/test").send({
      serverUrl: "https://jf.example.com",
      authMode: "apikey",
      apiKey: "key123",
      userId: "u1",
    });
    expect(testConnection).toHaveBeenCalledWith(
      expect.objectContaining({ authMode: "apikey", apiKey: "key123", userId: "u1" }),
    );
  });

  it("is 403 for a member lacking platform.auth", async () => {
    const { app, testConnection } = mount({}, { role: "member", capabilities: new Set([]) });
    const res = await request(app).post("/api/auth/jellyfin/test").send({});
    expect(res.status).toBe(403);
    expect(testConnection).not.toHaveBeenCalled();
  });
});

describe("auth router /cookie endpoints", () => {
  function mountCookie(user: unknown = { role: "admin" }) {
    const netease = {
      platform: "netease",
      setCookie: vi.fn(),
      getCookie: vi.fn(() => ""),
    } as unknown as MusicProvider;
    const qq = {
      platform: "qq",
      setCookie: vi.fn(),
      getCookie: vi.fn(() => ""),
    } as unknown as MusicProvider;
    const bilibili = {
      platform: "bilibili",
      setCookie: vi.fn(),
      getCookie: vi.fn(() => ""),
    } as unknown as MusicProvider;
    const cookieStore = {
      save: vi.fn(),
      load: vi.fn(() => ""),
      delete: vi.fn(),
    };

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as { user?: unknown }).user = user; next(); });
    app.use(
      "/api/auth",
      createAuthRouter(
        netease, qq, bilibili,
        pino({ level: "silent" }), cookieStore as any,
      ),
    );
    return { app, netease, qq, bilibili, cookieStore };
  }

  it("saves a valid cookie via POST /api/auth/cookie", async () => {
    const { app, netease, cookieStore } = mountCookie();
    const res = await request(app)
      .post("/api/auth/cookie")
      .send({ platform: "netease", cookie: "MUSIC_U=valid_cookie" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(netease.setCookie).toHaveBeenCalledWith("MUSIC_U=valid_cookie");
    expect(cookieStore.save).toHaveBeenCalledWith("netease", "MUSIC_U=valid_cookie");
  });

  it("clears cookie via POST /api/auth/cookie with empty string", async () => {
    const { app, netease, cookieStore } = mountCookie();
    const res = await request(app)
      .post("/api/auth/cookie")
      .send({ platform: "netease", cookie: "   " });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.cleared).toBe(true);
    expect(netease.setCookie).toHaveBeenCalledWith("");
    expect(cookieStore.delete).toHaveBeenCalledWith("netease");
  });

  it("clears cookie via DELETE /api/auth/cookie/:platform", async () => {
    const { app, qq, cookieStore } = mountCookie();
    const res = await request(app).delete("/api/auth/cookie/qq");
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.cleared).toBe(true);
    expect(qq.setCookie).toHaveBeenCalledWith("");
    expect(cookieStore.delete).toHaveBeenCalledWith("qq");
  });

  it("clears cookie via DELETE /api/auth/cookie with body", async () => {
    const { app, bilibili, cookieStore } = mountCookie();
    const res = await request(app)
      .delete("/api/auth/cookie")
      .send({ platform: "bilibili" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.cleared).toBe(true);
    expect(bilibili.setCookie).toHaveBeenCalledWith("");
    expect(cookieStore.delete).toHaveBeenCalledWith("bilibili");
  });

  it("rejects unauthorized user with 403 on DELETE /api/auth/cookie/:platform", async () => {
    const { app, cookieStore } = mountCookie({ role: "member", capabilities: new Set([]) });
    const res = await request(app).delete("/api/auth/cookie/netease");
    expect(res.status).toBe(403);
    expect(cookieStore.delete).not.toHaveBeenCalled();
  });
});

describe("auth router POST /applemusic/test", () => {
  it("tests connection with candidate or unmasked stored proxy and enforces platform.auth", async () => {
    const testConnection = vi.fn().mockResolvedValue({
      ok: true,
      anonymousTokenOk: true,
      message: "Apple Music 公开歌单解析连通正常",
    });
    const config = {
      appleMusic: {
        matchOrder: ["netease", "qq", "kugou"],
        proxyUrl: "http://alice:realSecret@127.0.0.1:42251",
        mediaUserToken: "stored-token",
      },
    } as any;

    const mount = (user: any) => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as any).user = user;
        next();
      });
      app.use(
        "/api/auth",
        createAuthRouter(
          { platform: "netease" } as any,
          { platform: "qq" } as any,
          { platform: "bilibili" } as any,
          pino({ level: "silent" }),
          undefined,
          undefined,
          undefined,
          undefined,
          config,
          { testConnection },
        ),
      );
      return app;
    };

    // Unauthorized member gets 403
    const denied = await request(mount({ role: "member", capabilities: new Set([]) }))
      .post("/api/auth/applemusic/test")
      .send({});
    expect(denied.status).toBe(403);

    // Passing masked proxy restores real stored proxy for testConnection
    const ok = await request(mount({ role: "admin" }))
      .post("/api/auth/applemusic/test")
      .send({ proxyUrl: "http://alice:***@127.0.0.1:42251" });
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    expect(testConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        proxyUrl: "http://alice:realSecret@127.0.0.1:42251",
      }),
    );
  });
});

describe("auth router POST /subsonic/test", () => {
  function mount(stored: Partial<SubsonicConfig> = {}, user: unknown = { role: "admin" }, withProvider = true) {
    const config = getDefaultConfig();
    Object.assign(config.subsonic, stored);
    const testConnection = vi.fn().mockResolvedValue({ ok: true, serverName: "navidrome", version: "0.53.3" });
    const subsonic = withProvider
      ? ({ platform: "subsonic", testConnection } as unknown as Pick<SubsonicProvider, "getAuthStatus" | "testConnection">)
      : undefined;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as { user?: unknown }).user = user; next(); });
    app.use(
      "/api/auth",
      createAuthRouter(
        fakeProvider("netease"), fakeProvider("qq"), fakeProvider("bilibili"),
        pino({ level: "silent" }), undefined, undefined, undefined, undefined, config, undefined, subsonic,
      ),
    );
    return { app, testConnection };
  }

  it("reuses the stored password when the field is left blank", async () => {
    const { app, testConnection } = mount({
      serverUrl: "https://music.example.com", username: "bob", password: "stored-pw",
    });
    const res = await request(app).post("/api/auth/subsonic/test").send({ username: "bob", password: "" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, serverName: "navidrome", version: "0.53.3" });
    expect(testConnection).toHaveBeenCalledWith(expect.objectContaining({
      serverUrl: "https://music.example.com", username: "bob", password: "stored-pw",
    }));
  });

  it("passes temporary credentials through untouched", async () => {
    const { app, testConnection } = mount();
    await request(app).post("/api/auth/subsonic/test")
      .send({ serverUrl: "https://other.example.com", username: "alice", password: "fresh" });
    expect(testConnection).toHaveBeenCalledWith(expect.objectContaining({
      serverUrl: "https://other.example.com", username: "alice", password: "fresh",
    }));
  });

  it("is 403 for a member lacking bot.manage", async () => {
    const { app, testConnection } = mount({}, { role: "member", capabilities: new Set([]) });
    const res = await request(app).post("/api/auth/subsonic/test").send({});
    expect(res.status).toBe(403);
    expect(testConnection).not.toHaveBeenCalled();
  });

  it("is 501 when no Subsonic provider is configured", async () => {
    const { app } = mount({}, { role: "admin" }, false);
    const res = await request(app).post("/api/auth/subsonic/test").send({});
    expect(res.status).toBe(501);
  });
});

describe("managed QQ authentication routes", () => {
  function mount(managed: boolean, user: unknown = { role: "admin" }) {
    const renewal = {
      renewalStatus: "scheduled" as const,
      nextRefreshAt: "2026-11-10T00:00:00.000Z",
      lastRefreshAt: "2026-11-09T00:00:00.000Z",
    };
    const refresh = vi.fn().mockResolvedValue("refreshed");
    const qq = {
      platform: "qq",
      managedSession: managed ? { refresh, getStatus: () => renewal } : undefined,
      checkQrCodeStatus: vi.fn().mockResolvedValue("confirmed"),
      setCookie: vi.fn(),
      getCookie: () => "private-test-cookie",
      getAuthStatus: vi.fn().mockResolvedValue({ loggedIn: true }),
    } as unknown as QQMusicProvider;
    const legacyStore = { load: vi.fn(), save: vi.fn(), delete: vi.fn() };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as { user?: unknown }).user = user; next(); });
    app.use("/api/auth", createAuthRouter(
      fakeProvider("netease"), qq, fakeProvider("bilibili"), pino({ level: "silent" }), legacyStore,
    ));
    return { app, qq, refresh, legacyStore };
  }

  it("returns status only and delegates persistence to the managed session", async () => {
    const { app, qq, refresh, legacyStore } = mount(true);
    await request(app).get("/api/auth/qrcode/status").query({ platform: "qq", key: "opaque" }).expect(200);
    await request(app).post("/api/auth/cookie").send({ platform: "qq", cookie: "uin=1" }).expect(200);
    expect(qq.setCookie).toHaveBeenCalledWith("uin=1");
    expect(legacyStore.save).not.toHaveBeenCalled();
    const status = await request(app).get("/api/auth/status").query({ platform: "qq" }).expect(200);
    expect(status.body.lastRefreshAt).toBe("2026-11-09T00:00:00.000Z");
    const res = await request(app).post("/api/auth/qq/refresh").expect(200);
    expect(res.body).toEqual({
      outcome: "refreshed", renewalStatus: "scheduled", nextRefreshAt: "2026-11-10T00:00:00.000Z",
      lastRefreshAt: "2026-11-09T00:00:00.000Z",
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("guards managed QQ polling and refresh with platform.auth", async () => {
    const { app, qq, refresh } = mount(true, { role: "member", capabilities: new Set() });
    await request(app).get("/api/auth/qrcode/status").query({ platform: "qq", key: "opaque" }).expect(403);
    await request(app).post("/api/auth/qq/refresh").expect(403);
    expect(qq.checkQrCodeStatus).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("continues persisting the legacy cookie when the feature is disabled", async () => {
    const { app, legacyStore } = mount(false);
    await request(app).get("/api/auth/qrcode/status").query({ platform: "qq", key: "legacy" }).expect(200);
    expect(legacyStore.save).toHaveBeenCalledWith("qq", "private-test-cookie");
    await request(app).post("/api/auth/qq/refresh").expect(404);
  });

  it("keeps the current QQ cookie when an unmanaged import cannot be saved", async () => {
    const { app, qq, legacyStore } = mount(false);
    legacyStore.save.mockImplementationOnce(() => { throw new Error("test write failed"); });
    await request(app).post("/api/auth/cookie").send({ platform: "qq", cookie: "uin=999" }).expect(503);
    expect(qq.setCookie).not.toHaveBeenCalled();
    await request(app).post("/api/auth/cookie").send({ platform: "qq", cookie: "uin=999" }).expect(200);
    expect(legacyStore.save).toHaveBeenLastCalledWith("qq", "uin=999");
    expect(qq.setCookie).toHaveBeenCalledWith("uin=999");
  });
});

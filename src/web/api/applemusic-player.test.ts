import { describe, it, expect, vi } from "vitest";
import express from "express";
import request from "supertest";
import pino from "pino";
import { createPlayerRouter } from "./player.js";
import type { BotManager } from "../../bot/manager.js";

describe("player router Apple Music routes", () => {
  function mount(user: any, botOverrides: Record<string, any> = {}) {
    const bot = {
      id: "bot-1",
      importAppleMusicPlaylist: vi.fn().mockResolvedValue({
        ok: true,
        message: "已开播",
        playlistName: "测试歌单",
        totalCount: 10,
        matchedCount: 9,
        unmatchedCount: 1,
        backgroundPending: 0,
        breakdown: { netease: 6, qq: 2, kugou: 1 },
      }),
      matchAndPlayAppleMusicTrack: vi.fn().mockResolvedValue({
        ok: true,
        message: "已匹配 [网易云] 正在播放：晴天 - 周杰伦",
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
    return { app, bot };
  }

  it("POST /:botId/applemusic/play-playlist validates URL, enforces guest playCollection, and calls bot", async () => {
    const admin = { id: "u1", username: "admin", role: "admin", bots: "all" };
    const { app, bot } = mount(admin);

    const bad = await request(app)
      .post("/api/player/bot-1/applemusic/play-playlist")
      .send({ url: "https://example.com/not-am" });
    expect(bad.status).toBe(400);

    const ok = await request(app)
      .post("/api/player/bot-1/applemusic/play-playlist")
      .send({ url: "https://music.apple.com/cn/playlist/test/pl.u-123", mode: "append" });
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    expect(ok.body.matchedCount).toBe(9);
    expect(bot.importAppleMusicPlaylist).toHaveBeenCalledWith(
      "https://music.apple.com/cn/playlist/test/pl.u-123",
      "append",
      "admin",
      "u1",
    );

    const albumOk = await request(app)
      .post("/api/player/bot-1/applemusic/play-playlist")
      .send({
        url: "https://music.apple.com/cn/album/%E9%86%9C%E5%A5%B4%E5%85%92/1676735354?ls",
        mode: "replace",
      });
    expect(albumOk.status).toBe(200);
    expect(albumOk.body.ok).toBe(true);
    expect(bot.importAppleMusicPlaylist).toHaveBeenCalledWith(
      "https://music.apple.com/cn/album/%E9%86%9C%E5%A5%B4%E5%85%92/1676735354?ls",
      "replace",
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
      .post("/api/player/bot-1/applemusic/play-playlist")
      .send({ url: "https://music.apple.com/cn/playlist/test/pl.u-123" });
    expect(guestRes.status).toBe(403);
  });

  it("POST /:botId/applemusic/play-track enforces per-action authorization and returns matched song", async () => {
    const guestAddOnly = {
      id: "g1",
      username: "guest",
      role: "guest",
      bots: "all",
      guest: { addToQueue: true, playNow: false, playNext: false },
    };
    const { app, bot } = mount(guestAddOnly);
    const track = { id: "am1", name: "晴天", artist: "周杰伦", album: "叶惠美", duration: 269, coverUrl: "" };

    // Unknown action -> 400
    const badAction = await request(app)
      .post("/api/player/bot-1/applemusic/play-track")
      .send({ track, action: "destroy" });
    expect(badAction.status).toBe(400);

    // play denied for guest without playNow
    const playDenied = await request(app)
      .post("/api/player/bot-1/applemusic/play-track")
      .send({ track, action: "play" });
    expect(playDenied.status).toBe(403);

    // playNext denied for guest without playNext
    const nextDenied = await request(app)
      .post("/api/player/bot-1/applemusic/play-track")
      .send({ track, action: "playNext" });
    expect(nextDenied.status).toBe(403);

    // add allowed for guest with addToQueue
    const addOk = await request(app)
      .post("/api/player/bot-1/applemusic/play-track")
      .send({ track, action: "add" });
    expect(addOk.status).toBe(200);
    expect(addOk.body.ok).toBe(true);
    expect(addOk.body.song.platform).toBe("netease");
    expect(bot.matchAndPlayAppleMusicTrack).toHaveBeenCalledWith(
      track,
      "add",
      "guest",
      "g1",
    );
  });
});

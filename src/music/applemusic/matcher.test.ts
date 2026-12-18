import { describe, it, expect, vi } from "vitest";
import { SongUrlUnavailable, type MusicProvider, type Song, type SongUrlResult } from "../provider.js";
import { getDefaultConfig, type BotConfig } from "../../data/config.js";
import {
  CrossPlatformTrackMatcher,
  MATCH_MIN_SCORE,
  cleanTrackTitle,
  scoreCandidate,
  toSimplifiedChinese,
} from "./matcher.js";
import type { AppleMusicTrack } from "./types.js";

function makeSong(overrides: Partial<Song>): Song {
  return {
    id: "1",
    name: "晴天",
    artist: "周杰伦",
    album: "叶惠美",
    duration: 269,
    coverUrl: "",
    platform: "netease",
    ...overrides,
  };
}

function makeProvider(
  platform: "netease" | "qq" | "kugou",
  songs: Song[],
  urlResolver?: (id: string) => Promise<SongUrlResult | null>,
): MusicProvider {
  return {
    platform,
    search: vi.fn(async () => ({ songs, albums: [], playlists: [] })),
    getSongUrl: vi.fn(
      urlResolver ?? (async (id: string) => ({ url: `https://${platform}.example/${id}.mp3` })),
    ),
  } as unknown as MusicProvider;
}

describe("text cleaning and scoring", () => {
  it("converts common Traditional Chinese artist & song names to Simplified", () => {
    expect(toSimplifiedChinese("周杰倫")).toBe("周杰伦");
    expect(toSimplifiedChinese("陳奕迅")).toBe("陈奕迅");
    expect(toSimplifiedChinese("鄧紫棋")).toBe("邓紫棋");
    expect(toSimplifiedChinese("說好不哭")).toBe("说好不哭");
  });

  it("strips feat / remaster / deluxe / explicit tags from track title", () => {
    expect(cleanTrackTitle("Blinding Lights (Remastered 2023)")).toBe("Blinding Lights");
    expect(cleanTrackTitle("珊瑚海 (feat. 梁心颐)")).toBe("珊瑚海");
    expect(cleanTrackTitle("Shape of You (Deluxe Edition)")).toBe("Shape of You");
  });

  it("scores Traditional Chinese Apple Music track high against Simplified catalog hit", () => {
    const source: AppleMusicTrack = {
      id: "am1",
      name: "說好不哭",
      artist: "周杰倫",
      album: "說好不哭",
      duration: 222,
      coverUrl: "",
    };
    const studioHit = makeSong({
      name: "说好不哭",
      artist: "周杰伦",
      album: "说好不哭",
      duration: 223,
    });
    const djFake = makeSong({
      name: "说好不哭 (DJ热播版)",
      artist: "未知DJ",
      album: "抖音热歌",
      duration: 180,
    });

    const studioScore = scoreCandidate(source, studioHit);
    const djScore = scoreCandidate(source, djFake);
    expect(studioScore).toBeGreaterThanOrEqual(95);
    expect(djScore).toBeLessThan(MATCH_MIN_SCORE);
  });

  it("penalizes Live / 伴奏 / Cover when source is studio version, and prefers Live when source is Live", () => {
    const studioSource: AppleMusicTrack = {
      id: "am2",
      name: "晴天",
      artist: "周杰伦",
      album: "叶惠美",
      duration: 269,
      coverUrl: "",
    };
    const studioCand = makeSong({ name: "晴天", artist: "周杰伦", duration: 269 });
    const liveCand = makeSong({ name: "晴天 (Live)", artist: "周杰伦", duration: 270 });
    const instCand = makeSong({ name: "晴天 (伴奏)", artist: "周杰伦", duration: 269 });

    expect(scoreCandidate(studioSource, studioCand)).toBeGreaterThan(
      scoreCandidate(studioSource, liveCand) + 15,
    );
    expect(scoreCandidate(studioSource, studioCand)).toBeGreaterThan(
      scoreCandidate(studioSource, instCand) + 20,
    );

    const liveSource: AppleMusicTrack = {
      ...studioSource,
      name: "晴天 (Live)",
    };
    expect(scoreCandidate(liveSource, liveCand)).toBeGreaterThan(
      scoreCandidate(liveSource, studioCand),
    );
  });

  it("rewards close duration and penalizes large duration mismatch", () => {
    const source: AppleMusicTrack = {
      id: "am3",
      name: "稻香",
      artist: "周杰伦",
      album: "魔杰座",
      duration: 223,
      coverUrl: "",
    };
    const exact = makeSong({ name: "稻香", artist: "周杰伦", duration: 224 });
    const far = makeSong({ name: "稻香", artist: "周杰伦", duration: 310 });

    expect(scoreCandidate(source, exact) - scoreCandidate(source, far)).toBeGreaterThanOrEqual(35);
  });
});

describe("CrossPlatformTrackMatcher", () => {
  const sampleTrack: AppleMusicTrack = {
    id: "am-100",
    name: "晴天",
    artist: "周杰倫",
    album: "葉惠美",
    duration: 269,
    coverUrl: "",
  };

  it("switches from NetEase VIP trial to QQ Music full playable track", async () => {
    const cfg: BotConfig = getDefaultConfig();
    const netease = makeProvider(
      "netease",
      [makeSong({ id: "n1", platform: "netease", vip: true })],
      async () => ({ url: "https://netease/trial.mp3", trialDuration: 30 }),
    );
    const qq = makeProvider(
      "qq",
      [makeSong({ id: "q1", platform: "qq", vip: true })],
      async () => ({ url: "https://qq/full.mp3" }),
    );
    const kugou = makeProvider("kugou", []);

    const matcher = new CrossPlatformTrackMatcher({
      providers: { netease, qq, kugou },
      getConfig: () => cfg,
    });

    const res = await matcher.matchTrack(sampleTrack, { verifyPlayable: true });
    expect(res).not.toBeNull();
    expect(res?.platform).toBe("qq");
    expect(res?.song.id).toBe("q1");
    expect(res?.isTrial).toBe(false);
    expect(netease.getSongUrl).toHaveBeenCalledWith("n1");
    expect(qq.getSongUrl).toHaveBeenCalledWith("q1");
  });

  it("falls back to best trial clip when all platforms only return trial fragments", async () => {
    const cfg: BotConfig = getDefaultConfig();
    const netease = makeProvider(
      "netease",
      [makeSong({ id: "n-trial", platform: "netease", vip: true })],
      async () => ({ url: "https://netease/trial.mp3", trialDuration: 30 }),
    );
    const qq = makeProvider(
      "qq",
      [makeSong({ id: "q-trial", platform: "qq", vip: true, duration: 295 })],
      async () => ({ url: "https://qq/trial.mp3", trialDuration: 30 }),
    );
    const kugou = makeProvider("kugou", []);

    const matcher = new CrossPlatformTrackMatcher({
      providers: { netease, qq, kugou },
      getConfig: () => cfg,
    });

    const res = await matcher.matchTrack(sampleTrack, { verifyPlayable: true });
    expect(res).not.toBeNull();
    expect(res?.platform).toBe("netease");
    expect(res?.isTrial).toBe(true);
  });

  it("skips disabled platforms in enabledProviders", async () => {
    const cfg: BotConfig = getDefaultConfig();
    cfg.enabledProviders = ["qq", "kugou"]; // netease disabled

    const netease = makeProvider("netease", [makeSong({ id: "n1", platform: "netease" })]);
    const qq = makeProvider("qq", [makeSong({ id: "q1", platform: "qq" })]);
    const kugou = makeProvider("kugou", []);

    const matcher = new CrossPlatformTrackMatcher({
      providers: { netease, qq, kugou },
      getConfig: () => cfg,
    });

    const res = await matcher.matchTrack(sampleTrack, { verifyPlayable: true });
    expect(res?.platform).toBe("qq");
    expect(netease.search).not.toHaveBeenCalled();
  });

  it("skips getSongUrl for non-VIP tracks when verifyPlayable is false, but still checks VIP tracks", async () => {
    const cfg: BotConfig = getDefaultConfig();
    const freeNetease = makeProvider("netease", [
      makeSong({ id: "n-free", platform: "netease", vip: false }),
    ]);

    const matcherFree = new CrossPlatformTrackMatcher({
      providers: { netease: freeNetease },
      getConfig: () => cfg,
    });
    const freeHit = await matcherFree.matchTrack(sampleTrack, { verifyPlayable: false });
    expect(freeHit?.song.id).toBe("n-free");
    expect(freeNetease.getSongUrl).not.toHaveBeenCalled();

    // Now VIP track on netease (trial only) -> must verify & fall through to free kugou!
    const vipNetease = makeProvider(
      "netease",
      [makeSong({ id: "n-vip", platform: "netease", vip: true })],
      async () => ({ url: "https://netease/trial.mp3", trialDuration: 30 }),
    );
    const freeKugou = makeProvider("kugou", [
      makeSong({ id: "k-free", platform: "kugou", vip: false }),
    ]);
    const matcherVip = new CrossPlatformTrackMatcher({
      providers: { netease: vipNetease, kugou: freeKugou },
      getConfig: () => cfg,
    });
    const vipFallbackHit = await matcherVip.matchTrack(sampleTrack, { verifyPlayable: false });
    expect(vipNetease.getSongUrl).toHaveBeenCalledWith("n-vip");
    expect(vipFallbackHit?.platform).toBe("kugou");
    expect(vipFallbackHit?.song.id).toBe("k-free");
    expect(freeKugou.getSongUrl).not.toHaveBeenCalled();
  });

  it("caches match results in LRU and invalidates when matchOrder changes or cleared", async () => {
    const cfg: BotConfig = getDefaultConfig();
    const netease = makeProvider("netease", [makeSong({ id: "n1", platform: "netease" })]);
    const qq = makeProvider("qq", [makeSong({ id: "q1", platform: "qq" })]);

    const matcher = new CrossPlatformTrackMatcher({
      providers: { netease, qq },
      getConfig: () => cfg,
    });

    const first = await matcher.matchTrack(sampleTrack, { verifyPlayable: true });
    const second = await matcher.matchTrack(sampleTrack, { verifyPlayable: true });
    expect(first?.song.id).toBe("n1");
    expect(second?.song.id).toBe("n1");
    expect(netease.search).toHaveBeenCalledTimes(1);

    // Changing matchOrder shifts cache key automatically
    cfg.appleMusic.matchOrder = ["qq", "netease", "kugou"];
    const third = await matcher.matchTrack(sampleTrack, { verifyPlayable: true });
    expect(third?.platform).toBe("qq");
    expect(qq.search).toHaveBeenCalledTimes(1);
  });

  it("verifies candidates whose vip flag is undefined even when verifyPlayable is false, skipping unplayable Kugou tracks", async () => {
    const cfg: BotConfig = getDefaultConfig();
    const kugou = makeProvider(
      "kugou",
      [makeSong({ id: "k-unknown", platform: "kugou" })], // vip undefined
      async () => {
        throw new SongUrlUnavailable({
          platform: "kugou",
          songId: "k-unknown",
          code: "unknown",
          message: "酷狗未返回播放地址",
        });
      },
    );
    const qq = makeProvider(
      "qq",
      [makeSong({ id: "q-free", platform: "qq", vip: false })],
    );
    cfg.appleMusic.matchOrder = ["kugou", "qq", "netease"];

    const matcher = new CrossPlatformTrackMatcher({
      providers: { kugou, qq },
      getConfig: () => cfg,
    });

    const res = await matcher.matchTrack(sampleTrack, { verifyPlayable: false });
    expect(kugou.getSongUrl).toHaveBeenCalledWith("k-unknown");
    expect(res?.platform).toBe("qq");
    expect(res?.song.id).toBe("q-free");
    expect(qq.getSongUrl).not.toHaveBeenCalled();
  });

  it("stops probing remaining candidates on a platform after provider_verification_required", async () => {
    const cfg: BotConfig = getDefaultConfig();
    cfg.appleMusic.matchOrder = ["kugou", "qq"];
    const kugou = makeProvider(
      "kugou",
      [
        makeSong({ id: "k1", platform: "kugou", vip: true }),
        makeSong({ id: "k2", platform: "kugou", vip: true }),
      ],
      async (id) => {
        throw new SongUrlUnavailable({
          platform: "kugou",
          songId: id,
          code: "provider_verification_required",
          message: "酷狗要求完成验证（20028）",
        });
      },
    );
    const qq = makeProvider("qq", [makeSong({ id: "q1", platform: "qq", vip: false })]);

    const matcher = new CrossPlatformTrackMatcher({
      providers: { kugou, qq },
      getConfig: () => cfg,
    });

    const res = await matcher.matchTrack(sampleTrack, { verifyPlayable: false });
    expect(kugou.getSongUrl).toHaveBeenCalledTimes(1);
    expect(res?.platform).toBe("qq");
  });
});

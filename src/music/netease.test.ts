import { describe, it, expect, vi } from "vitest";
import {
  parseLyrics,
  mapNeteaseAlbums,
  mapNeteaseSongs,
  mapNeteaseArtists,
  parseNeteaseTrial,
  sanitizeNeteaseCookie,
  NeteaseProvider,
} from "./netease.js";

describe("NetEase adapter", () => {
  it("parses LRC format lyrics", () => {
    const lrc = `[00:00.00] 作词 : 周杰伦
[00:01.00] 作曲 : 周杰伦
[00:12.50]故事的小黄花
[00:15.80]从出生那年就飘着`;

    const lines = parseLyrics(lrc);
    expect(lines).toHaveLength(2);
    expect(lines[0].time).toBeCloseTo(12.5, 1);
    expect(lines[0].text).toBe("故事的小黄花");
    expect(lines[1].time).toBeCloseTo(15.8, 1);
    expect(lines[1].text).toBe("从出生那年就飘着");
  });

  it("handles empty lyrics", () => {
    const lines = parseLyrics("");
    expect(lines).toHaveLength(0);
  });

  it("merges translation lyrics", () => {
    const lrc = "[00:12.50]Hello world";
    const tlyric = "[00:12.50]你好世界";
    const lines = parseLyrics(lrc, tlyric);
    expect(lines[0].text).toBe("Hello world");
    expect(lines[0].translation).toBe("你好世界");
  });

  it("mapNeteaseAlbums maps raw cloudsearch albums to Album shape", () => {
    const raw = [
      {
        id: 42,
        name: "Album A",
        picUrl: "https://x/p.jpg",
        artists: [{ name: "Artist X" }, { name: "Featured Y" }],
        size: 12,
      },
      {
        id: 99,
        name: "Album B",
        picUrl: "",
        artists: [],
      },
    ];
    expect(mapNeteaseAlbums(raw)).toEqual([
      { id: "42", name: "Album A", artist: "Artist X / Featured Y", coverUrl: "https://x/p.jpg", songCount: 12, platform: "netease" },
      { id: "99", name: "Album B", artist: "", coverUrl: "", songCount: 0, platform: "netease" },
    ]);
  });

  it("mapNeteaseAlbums returns [] for empty/null input", () => {
    expect(mapNeteaseAlbums([])).toEqual([]);
    expect(mapNeteaseAlbums(null as any)).toEqual([]);
    expect(mapNeteaseAlbums(undefined as any)).toEqual([]);
  });

  it("mapNeteaseSongs maps fee to vip flag (1/4 = vip, 0/8 = free)", () => {
    const raw = [
      { id: 1, name: "VIP", ar: [{ name: "A" }], al: { name: "Al", picUrl: "p" }, dt: 180000, fee: 1 },
      { id: 2, name: "Album-only", ar: [], al: { name: "Al", picUrl: "" }, dt: 0, fee: 4 },
      { id: 3, name: "Free", ar: [], al: {}, dt: 0, fee: 0 },
      { id: 4, name: "Free low-quality", ar: [], al: {}, dt: 0, fee: 8 },
    ];
    const out = mapNeteaseSongs(raw);
    expect(out[0].vip).toBe(true);
    expect(out[1].vip).toBe(true);
    expect(out[2].vip).toBe(false);
    expect(out[3].vip).toBe(false); // fee=8 plays in full (low quality), NOT vip
  });

  it("mapNeteaseSongs accepts artists/album/duration aliases (personal_fm shape)", () => {
    const out = mapNeteaseSongs([
      { id: 9, name: "FM", artists: [{ name: "B" }], album: { name: "Al2", picUrl: "p2" }, duration: 200000, fee: 0 },
    ]);
    expect(out[0]).toMatchObject({ artist: "B", album: "Al2", coverUrl: "p2", vip: false });
  });

  it("parseNeteaseTrial maps freeTrialInfo to trial seconds", () => {
    // 无试听（VIP/免费）
    expect(parseNeteaseTrial({})).toBeUndefined();
    expect(parseNeteaseTrial({ freeTrialInfo: null })).toBeUndefined();
    // 标准秒
    expect(parseNeteaseTrial({ freeTrialInfo: { start: 0, end: 30 } })).toBe(30);
    expect(parseNeteaseTrial({ freeTrialInfo: { start: 5, end: 35 } })).toBe(30);
    // 别名容忍 begin/trialBegin
    expect(parseNeteaseTrial({ freeTrialInfo: { begin: 0, end: 30 } })).toBe(30);
    // 毫秒兜底（end>1000）
    expect(parseNeteaseTrial({ freeTrialInfo: { start: 0, end: 30000 } })).toBe(30);
    // 异常 end<=start
    expect(parseNeteaseTrial({ freeTrialInfo: { start: 0, end: 0 } })).toBeUndefined();
  });
});

describe("NeteaseProvider.search pagination", () => {
  function mockProvider() {
    const p = new NeteaseProvider("http://x");
    const get = vi.fn().mockResolvedValue({
      data: { result: { songs: [], playlists: [], albums: [] } },
    });
    (p as any).api = { get };
    return { p, get };
  }

  /** Find the /cloudsearch call whose params.type matches. */
  function callByType(get: ReturnType<typeof vi.fn>, type: number) {
    const call = get.mock.calls.find((c: any[]) => c[1]?.params?.type === type);
    expect(call, `expected a /cloudsearch call with type=${type}`).toBeTruthy();
    return call![1].params as Record<string, unknown>;
  }

  it("forwards offset for songs and uses real limit+offset for playlists/albums", async () => {
    const { p, get } = mockProvider();
    await p.search("hello", 20, 20);

    // songs (type 1): offset forwarded, limit unchanged
    const songs = callByType(get, 1);
    expect(songs.limit).toBe(20);
    expect(songs.offset).toBe(20);

    // playlists (type 1000): limit-driven (NOT hardcoded 10) + offset
    const playlists = callByType(get, 1000);
    expect(playlists.limit).toBe(20);
    expect(playlists.offset).toBe(20);

    // albums (type 10): limit-driven (NOT hardcoded 10) + offset
    const albums = callByType(get, 10);
    expect(albums.limit).toBe(20);
    expect(albums.offset).toBe(20);
  });

  it("defaults offset to 0 (backward compatible)", async () => {
    const { p, get } = mockProvider();
    await p.search("hello", 20);
    expect(callByType(get, 1).offset).toBe(0);
    expect(callByType(get, 1000).offset).toBe(0);
    expect(callByType(get, 10).offset).toBe(0);
  });

  it("requests artists (type=100) and returns them alongside songs/albums/playlists", async () => {
    const p = new NeteaseProvider("http://x");
    const get = vi.fn(async (_path: string, cfg: any) => ({
      data:
        cfg.params.type === 100
          ? { result: { artists: [{ id: 6452, name: "Adele", picUrl: "http://p/1.jpg", musicSize: 120 }] } }
          : { result: { songs: [], playlists: [], albums: [] } },
    }));
    (p as any).api = { get };

    const res = await p.search("adele", 20, 0);

    expect(callByType(get, 100).limit).toBe(20);
    expect(callByType(get, 100).offset).toBe(0);
    expect(res.artists).toEqual([
      {
        id: "6452",
        name: "Adele",
        avatarUrl: "http://p/1.jpg",
        aliases: [],
        songCount: 120,
        albumCount: undefined,
        platform: "netease",
      },
    ]);
  });
});

describe("NeteaseProvider.getPlaylistSongs (#200)", () => {
  function playlistFixture(size: number) {
    const warn = vi.fn();
    const ids = Array.from({ length: size }, (_, i) => i + 1);
    const get = vi.fn().mockResolvedValue({
      data: { playlist: { trackIds: ids.map(id => ({ id })) } },
    });
    const post = vi.fn(async (_path: string, body: { ids: string }) => ({
      data: { songs: body.ids.split(",").reverse().map(id => ({ id: Number(id) })) },
    }));
    const provider = new NeteaseProvider("http://x", { warn }).withCookie("MUSIC_U=test");
    (provider as any).api = { get, post };
    return { provider, ids, get, post, warn };
  }

  it.each([0, 12, 1000, 1360, 2000])("loads %i tracks in playlist order", async size => {
    const { provider, ids, get, post, warn } = playlistFixture(size);
    const songs = await provider.getPlaylistSongs("920292129");
    expect(songs.map(song => song.id)).toEqual(ids.map(String));
    expect(warn).not.toHaveBeenCalled();
    expect(get.mock.calls).toEqual([["/playlist/detail", {
      params: { id: "920292129", cookie: "MUSIC_U=test" },
    }]]);
    expect(post).toHaveBeenCalledTimes(Math.ceil(size / 1000));
    for (let offset = 0; offset < size; offset += 1000) {
      expect(post).toHaveBeenNthCalledWith(offset / 1000 + 1, "/song/detail", {
        ids: ids.slice(offset, offset + 1000).join(","), cookie: "MUSIC_U=test", crypto: "eapi",
      }, { headers: { "x-apicache-bypass": "1" } });
    }
  });

  it("continues past unavailable tracks in an earlier batch", async () => {
    const { provider, post, warn } = playlistFixture(1002);
    post.mockResolvedValueOnce({ data: { songs: [{ id: 1 }] } });
    const songs = await provider.getPlaylistSongs("920292129");
    expect(songs.map(song => song.id)).toEqual(["1", "1001", "1002"]);
    expect(warn.mock.calls).toEqual([[{
      playlistId: "920292129", expectedCount: 1002, matchedCount: 3, missingCount: 999,
    }, "NetEase playlist track IDs missing song details"]]);
  });

  it("propagates a failed batch instead of returning a partial playlist", async () => {
    const { provider, post, warn } = playlistFixture(1360);
    post.mockResolvedValueOnce({ data: { songs: [{ id: 1 }] } })
      .mockRejectedValueOnce(new Error("sidecar unavailable"));
    await expect(provider.getPlaylistSongs("920292129")).rejects.toThrow("sidecar unavailable");
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("NetEase playlist counts (#201)", () => {
  const summaries = [
    { id: 1, trackCount: 2, cloudTrackCount: 233 },
    { id: 2, trackCount: 337, cloudTrackCount: 7 },
    { id: 3, trackCount: 1360, cloudTrackCount: 3 },
    { id: 4, trackCount: 162, trackIds: [] },
    { id: 5, trackCount: 2, cloudTrackCount: 2, trackIds: [] },
    { id: 6, trackCount: 1, cloudTrackCount: 1, trackIds: [{ id: 10 }, { id: 20 }] },
  ];
  const visibleCounts = [235, 344, 1360, 162, 0];

  function fixture(cookie: string) {
    const provider = new NeteaseProvider("http://x").withCookie(cookie);
    const get = vi.fn(async (path: string, { params }: { params: Record<string, unknown> }) => {
      expect(params.cookie).toBe(cookie);
      switch (path) {
        case "/login/status": return { data: { data: { profile: { userId: 1 } } } };
        case "/user/playlist": return { data: { playlist: summaries } };
        case "/personalized": return { data: { result: summaries } };
        case "/cloudsearch": return { data: { result: { playlists: summaries } } };
        case "/playlist/detail": {
          const index = Number(params.id) - 1;
          const count = cookie === "account=owner" ? visibleCounts[index] : summaries[index].trackCount;
          return { data: { playlist: { ...summaries[index], trackIds: Array(count).fill({}) } } };
        }
        default: throw new Error("Unexpected endpoint: " + path);
      }
    });
    (provider as any).api = { get };
    return { provider, get };
  }

  it.each(["library", "recommendations", "search"])("counts visible cloud tracks in %s cards", async entry => {
    const { provider, get } = fixture("account=owner");
    let playlists;
    if (entry === "library") playlists = await provider.getUserPlaylists();
    else if (entry === "recommendations") playlists = await provider.getRecommendPlaylists();
    else playlists = (await provider.search("music")).playlists;
    expect(playlists.map(p => p.songCount)).toEqual([235, 344, 1360, 162, 0, 2]);
    const lookups = get.mock.calls.filter(([path]) => path === "/playlist/detail");
    expect(lookups.map(([, { params }]) => params.id)).toEqual(["1", "2", "3", "5"]);
  });

  it("respects the viewing account in playlist details and library cards", async () => {
    const owner = fixture("account=owner").provider;
    const guest = fixture("account=other").provider;
    expect((await owner.getPlaylistDetail("1"))?.songCount).toBe(235);
    expect((await guest.getPlaylistDetail("1"))?.songCount).toBe(2);
    expect((await guest.getUserPlaylists())[0].songCount).toBe(2);
  });

  it("keeps the card's original count if its detail request fails", async () => {
    const { provider } = fixture("account=owner");
    vi.spyOn(provider, "getPlaylistDetail").mockRejectedValueOnce(new Error("Unavailable"));
    const playlists = await provider.getUserPlaylists();
    expect(playlists.map(p => p.songCount)).toEqual([2, 344, 1360, 162, 0, 2]);
  });
});

describe("NetEase interruption recovery cache bypass", () => {
  it("requests a new sidecar cache key for interruption recovery", async () => {
    const provider = new NeteaseProvider("http://x");
    const get = vi.fn(async (_url: string, _config: unknown) => ({
      data: { data: [{ url: "http://cdn.example/track.mp3" }] },
    }));
    (provider as any).api = { get };
    await provider.getSongUrl("1");
    await provider.getSongUrl("1", undefined, { refresh: true });
    expect(get.mock.calls[0][1]).not.toHaveProperty("params.timestamp");
    expect(get.mock.calls[1][1]).toMatchObject({ params: { id: "1", timestamp: expect.any(Number) } });
  });
});

describe("mapNeteaseArtists (artist search + detail)", () => {
  it("maps cloudsearch type=100 artist entries", () => {
    const out = mapNeteaseArtists([
      {
        id: 6452,
        name: "Adele",
        picUrl: "http://p/1.jpg",
        alias: ["阿黛尔"],
        musicSize: 120,
        albumSize: 9,
      },
    ]);
    expect(out).toEqual([
      {
        id: "6452",
        name: "Adele",
        avatarUrl: "http://p/1.jpg",
        aliases: ["阿黛尔"],
        songCount: 120,
        albumCount: 9,
        platform: "netease",
      },
    ]);
  });

  it("falls back to img1v1Url/alia and drops non-string or empty aliases", () => {
    const out = mapNeteaseArtists([
      { id: 1, name: "X", img1v1Url: "http://p/2.jpg", alia: ["a", "", null, 3] },
    ]);
    expect(out[0].avatarUrl).toBe("http://p/2.jpg");
    expect(out[0].aliases).toEqual(["a"]);
    expect(out[0].songCount).toBeUndefined();
    expect(out[0].albumCount).toBeUndefined();
  });

  it("returns [] for empty/null input", () => {
    expect(mapNeteaseArtists([])).toEqual([]);
    expect(mapNeteaseArtists(null as any)).toEqual([]);
    expect(mapNeteaseArtists(undefined as any)).toEqual([]);
  });
});


describe("NeteaseProvider.getArtistAllSongs (全部歌曲 paging)", () => {
  const rawSongs = [
    { id: 1, name: "A", artists: [{ name: "X" }], album: { name: "Al" }, duration: 200000, fee: 0 },
    { id: 2, name: "B", artists: [{ name: "X" }], album: { name: "Al" }, duration: 100000, fee: 0 },
  ];

  function withGet(p: NeteaseProvider, impl: (path: string, cfg: any) => any) {
    const get = vi.fn(async (path: string, cfg: any) => ({ data: impl(path, cfg) }));
    (p as any).api = { get };
    return get;
  }

  it("pages /artist/songs with order=hot and reports total/hasMore", async () => {
    const p = new NeteaseProvider("http://x");
    const get = withGet(p, () => ({ songs: rawSongs, total: 345, more: true }));

    const page = await p.getArtistAllSongs("46487", 50, 50);

    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toBe("/artist/songs");
    expect(get.mock.calls[0][1].params).toMatchObject({
      id: "46487",
      limit: 50,
      offset: 50,
      order: "hot",
    });
    expect(page.songs.map((s) => s.id)).toEqual(["1", "2"]);
    expect(page.total).toBe(345);
    expect(page.hasMore).toBe(true);
  });

  it("derives hasMore from total when the upstream omits `more`", async () => {
    const p = new NeteaseProvider("http://x");
    withGet(p, (_path, cfg) => ({
      songs: rawSongs.slice(cfg.params.offset, cfg.params.offset + cfg.params.limit),
      total: 2,
    }));

    expect((await p.getArtistAllSongs("1", 0, 1)).hasMore).toBe(true);
    expect((await p.getArtistAllSongs("1", 1, 1)).hasMore).toBe(false);
  });

  it("clamps limit to 100, offset to >= 0, and derives a total when absent", async () => {
    const p = new NeteaseProvider("http://x");
    const get = withGet(p, () => ({ songs: rawSongs }));

    const page = await p.getArtistAllSongs("1", -5, 500);

    expect(get.mock.calls[0][1].params).toMatchObject({ limit: 100, offset: 0 });
    expect(page.total).toBe(2);
    expect(page.hasMore).toBe(false);
  });
});

describe("NeteaseProvider.getRecommendPlaylists", () => {
  function withGet(p: NeteaseProvider, impl: (path: string, cfg: any) => any) {
    const get = vi.fn(async (path: string, cfg: any) => ({ data: impl(path, cfg) }));
    (p as any).api = { get };
    return get;
  }

  it("uses global cookie params when no cookieOverride is passed", async () => {
    const p = new NeteaseProvider("http://x");
    p.setCookie("MUSIC_U=global_cookie");
    const get = withGet(p, () => ({
      result: [{ id: 123, name: "Global Rec", picUrl: "http://cover", trackCount: 10 }],
    }));

    const res = await p.getRecommendPlaylists();
    expect(res).toEqual([
      { id: "123", name: "Global Rec", coverUrl: "http://cover", songCount: 10, platform: "netease" },
    ]);
    expect(get).toHaveBeenCalledWith("/personalized", {
      params: { limit: 10, cookie: "MUSIC_U=global_cookie" },
    });
  });

  it("uses user cookie override when cookieOverride is provided", async () => {
    const p = new NeteaseProvider("http://x");
    p.setCookie("MUSIC_U=global_cookie");
    const get = withGet(p, () => ({
      result: [{ id: 456, name: "User Rec", picUrl: "http://cover2", trackCount: 20 }],
    }));

    const res = await p.getRecommendPlaylists("MUSIC_U=user_cookie");
    expect(res).toEqual([
      { id: "456", name: "User Rec", coverUrl: "http://cover2", songCount: 20, platform: "netease" },
    ]);
    expect(get).toHaveBeenCalledWith("/personalized", {
      params: { limit: 10, cookie: "MUSIC_U=user_cookie" },
    });
  });
});

describe("NeteaseProvider.scrobble", () => {
  it("reports startplay and play via clientlog eapi endpoint", async () => {
    const p = new NeteaseProvider("http://x");
    const post = vi.fn().mockResolvedValue({ status: 200, data: { code: 200 } });
    (p as any).clientlogClient = { post };

    const ok = await p.scrobble("123456", 120, "MUSIC_U=user_cookie; __csrf=test_csrf");
    expect(ok).toBe(true);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenNthCalledWith(
      1,
      "/eapi/feedback/weblog",
      expect.stringContaining("params="),
      expect.objectContaining({
        headers: expect.objectContaining({
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: expect.stringContaining("MUSIC_U=user_cookie"),
        }),
      }),
    );
    expect(post).toHaveBeenNthCalledWith(
      2,
      "/eapi/feedback/weblog",
      expect.stringContaining("params="),
      expect.objectContaining({
        headers: expect.objectContaining({
          "Content-Type": "application/x-www-form-urlencoded",
          Cookie: expect.stringContaining("MUSIC_U=user_cookie"),
        }),
      }),
    );
  });

  it("returns false if MUSIC_U is missing or songId is invalid", async () => {
    const p = new NeteaseProvider("http://x");
    const post = vi.fn();
    (p as any).clientlogClient = { post };

    // Missing MUSIC_U
    const okNoCookie = await p.scrobble("123456", 10, "other_cookie=1");
    expect(okNoCookie).toBe(false);
    expect(post).not.toHaveBeenCalled();

    // Invalid song id
    const okInvalidId = await p.scrobble("not-a-number", 10, "MUSIC_U=user_cookie");
    expect(okInvalidId).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it("returns false if response code is not 200 or request fails", async () => {
    const p = new NeteaseProvider("http://x");
    const post = vi.fn().mockResolvedValue({ status: 500, data: { code: 500 } });
    (p as any).clientlogClient = { post };

    const ok = await p.scrobble("123456", 10, "MUSIC_U=user_cookie");
    expect(ok).toBe(false);

    (p as any).clientlogClient.post = vi.fn().mockRejectedValue(new Error("Network error"));
    const ok2 = await p.scrobble("123456", 10, "MUSIC_U=user_cookie");
    expect(ok2).toBe(false);
  });
});

describe("NeteaseProvider.getSongUrl & cookie sanitization", () => {
  it("strips Set-Cookie metadata attributes while preserving auth keys", () => {
    const raw =
      "MUSIC_U=secret_token; Max-Age=2147483647; Expires=Mon, 04 Oct 2094 14:05:15 GMT; Path=/; HttpOnly;; __csrf=csrf_token; Path=/api/clientlog";
    expect(sanitizeNeteaseCookie(raw)).toBe("MUSIC_U=secret_token; __csrf=csrf_token");
  });

  it("injects os=iphone on primary /song/url/v1 request to align with eapi iPhone UA", async () => {
    const p = new NeteaseProvider("http://x");
    p.setCookie("MUSIC_U=abc; Max-Age=2147483647; Path=/; __csrf=def");
    const get = vi.fn().mockResolvedValue({
      data: { data: [{ url: "http://music.126.net/a.mp3" }] },
    });
    (p as any).api = { get };

    const res = await p.getSongUrl("406737702");
    expect(res).toEqual({ url: "http://music.126.net/a.mp3", trialDuration: undefined });
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith("/song/url/v1", {
      params: {
        id: "406737702",
        level: "exhigh",
        cookie: "MUSIC_U=abc; __csrf=def; os=iphone",
      },
    });
  });

  it("falls back to crypto=weapi when primary eapi request fails with 400 (-460)", async () => {
    const p = new NeteaseProvider("http://x");
    p.setCookie("MUSIC_U=abc; __csrf=def");
    const get = vi
      .fn()
      .mockRejectedValueOnce(new Error("Request failed with status code 400"))
      .mockResolvedValueOnce({
        data: { data: [{ url: "http://music.126.net/fallback.mp3" }] },
      });
    (p as any).api = { get };

    const res = await p.getSongUrl("406737702");
    expect(res).toEqual({ url: "http://music.126.net/fallback.mp3", trialDuration: undefined });
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenNthCalledWith(2, "/song/url/v1", {
      params: {
        id: "406737702",
        level: "exhigh",
        crypto: "weapi",
        cookie: "MUSIC_U=abc; __csrf=def",
      },
    });
  });
});



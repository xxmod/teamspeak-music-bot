import { describe, it, expect, vi } from "vitest";
import type { AxiosInstance } from "axios";
import { AppleMusicParseError, AppleMusicPlaylistParser } from "./parser.js";
import type { AppleMusicConfig } from "../../data/config.js";

function makeJwt(expSecondsFromNow = 3600): string {
  const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: "TESTKID" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ iss: "APPLE", exp: Math.floor(Date.now() / 1000) + expSecondsFromNow }),
  ).toString("base64url");
  return `${header}.${payload}.signaturetokenvalue1234567890`;
}

function makeMockHttp(handler: (url: string, config?: any) => Promise<any>): AxiosInstance {
  return {
    get: vi.fn(handler),
  } as unknown as AxiosInstance;
}

describe("AppleMusicPlaylistParser", () => {
  const baseConfig: AppleMusicConfig = {
    matchOrder: ["netease", "qq", "kugou"],
    proxyUrl: "",
    mediaUserToken: "",
  };

  it("extracts anonymous JWT, parses catalog playlist and concatenates paginated tracks", async () => {
    const token = makeJwt(3600);
    const httpClient = makeMockHttp(async (url, cfg) => {
      if (url.includes("/cn/browse")) {
        return {
          data: `<html><script type="module" src="/assets/index-abc123.js"></script></html>`,
        };
      }
      if (url.includes("/assets/index-abc123.js")) {
        return { data: `const devToken = "${token}";` };
      }
      if (url.includes("/v1/catalog/cn/playlists/pl.u-123?")) {
        expect(cfg?.headers?.Authorization).toBe(`Bearer ${token}`);
        return {
          data: {
            data: [
              {
                id: "pl.u-123",
                attributes: {
                  name: "华语精选",
                  description: { standard: "经典华语歌单" },
                  artwork: { url: "https://img/{w}x{h}bb.jpg" },
                },
                relationships: {
                  tracks: {
                    data: [
                      {
                        id: "1",
                        attributes: {
                          name: "晴天",
                          artistName: "周杰伦",
                          albumName: "叶惠美",
                          durationInMillis: 269000,
                          artwork: { url: "https://img/t1/{w}x{h}bb.jpg" },
                        },
                      },
                    ],
                    next: "/v1/catalog/cn/playlists/pl.u-123/tracks?offset=1",
                  },
                },
              },
            ],
          },
        };
      }
      if (url.includes("/v1/catalog/cn/playlists/pl.u-123/tracks?offset=1")) {
        return {
          data: {
            data: [
              {
                id: "2",
                attributes: {
                  name: "稻香",
                  artistName: "周杰伦",
                  albumName: "魔杰座",
                  durationInMillis: 223000,
                  artwork: { url: "https://img/t2/{w}x{h}bb.jpg" },
                },
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const parser = new AppleMusicPlaylistParser({
      getConfig: () => baseConfig,
      httpClient,
    });

    const playlist = await parser.parsePlaylist(
      "https://music.apple.com/cn/playlist/test/pl.u-123",
    );

    expect(playlist.name).toBe("华语精选");
    expect(playlist.description).toBe("经典华语歌单");
    expect(playlist.coverUrl).toBe("https://img/400x400bb.jpg");
    expect(playlist.tracks).toHaveLength(2);
    expect(playlist.tracks[0]).toMatchObject({
      id: "1",
      name: "晴天",
      artist: "周杰伦",
      duration: 269,
    });
    expect(playlist.tracks[1]).toMatchObject({
      id: "2",
      name: "稻香",
      artist: "周杰伦",
      duration: 223,
    });
  });

  it("refreshes anonymous JWT once on 401 and retries successfully", async () => {
    const staleToken = makeJwt(3600);
    const freshToken = makeJwt(7200);
    let bundleFetches = 0;

    const httpClient = makeMockHttp(async (url, cfg) => {
      if (url.includes("/cn/browse")) {
        return { data: `<script src="/assets/index-v1.js"></script>` };
      }
      if (url.includes("/assets/index-v1.js")) {
        bundleFetches++;
        return { data: `var t="${bundleFetches === 1 ? staleToken : freshToken}";` };
      }
      if (url.includes("/v1/catalog/cn/playlists/pl.retry")) {
        if (cfg?.headers?.Authorization === `Bearer ${staleToken}`) {
          const err: any = new Error("Unauthorized");
          err.response = { status: 401 };
          throw err;
        }
        return {
          data: {
            data: [
              {
                id: "pl.retry",
                attributes: { name: "重试成功" },
                relationships: {
                  tracks: {
                    data: [
                      {
                        id: "10",
                        attributes: {
                          name: "七里香",
                          artistName: "周杰伦",
                          albumName: "七里香",
                          durationInMillis: 299000,
                        },
                      },
                    ],
                  },
                },
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const parser = new AppleMusicPlaylistParser({
      getConfig: () => baseConfig,
      httpClient,
    });

    const pl = await parser.parsePlaylist("https://music.apple.com/cn/playlist/pl.retry");
    expect(pl.name).toBe("重试成功");
    expect(bundleFetches).toBe(2);
  });

  it("throws PRIVATE_TOKEN_REQUIRED (400) for library playlist without mediaUserToken", async () => {
    const httpClient = makeMockHttp(async () => {
      throw new Error("Should not hit network before checking mediaUserToken");
    });

    const parser = new AppleMusicPlaylistParser({
      getConfig: () => baseConfig,
      httpClient,
    });

    await expect(
      parser.parsePlaylist("https://music.apple.com/library/playlist/p.MySecretList"),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof AppleMusicParseError &&
        err.code === "PRIVATE_TOKEN_REQUIRED" &&
        err.statusCode === 400 &&
        err.message.includes("Media-User-Token")
      );
    });
  });

  it("sends Music-User-Token header for private library playlists when configured", async () => {
    const token = makeJwt(3600);
    const seenUserTokens: string[] = [];

    const httpClient = makeMockHttp(async (url, cfg) => {
      if (url.includes("/cn/browse")) {
        return { data: `<script src="/assets/index-lib.js"></script>` };
      }
      if (url.includes("/assets/index-lib.js")) {
        return { data: `"${token}"` };
      }
      if (url.includes("/v1/me/library/playlists/p.Lib1?")) {
        seenUserTokens.push(cfg?.headers?.["Music-User-Token"]);
        return {
          data: {
            data: [{ id: "p.Lib1", attributes: { name: "我的私有歌单" } }],
          },
        };
      }
      if (url.includes("/v1/me/library/playlists/p.Lib1/tracks")) {
        seenUserTokens.push(cfg?.headers?.["Music-User-Token"]);
        return {
          data: {
            data: [
              {
                id: "i.1",
                attributes: {
                  name: "富士山下",
                  artistName: "陈奕迅",
                  albumName: "What's Going On...?",
                  durationInMillis: 259000,
                },
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const parser = new AppleMusicPlaylistParser({
      getConfig: () => ({ ...baseConfig, mediaUserToken: "my-private-user-token" }),
      httpClient,
    });

    const pl = await parser.parsePlaylist("https://music.apple.com/library/playlist/p.Lib1");
    expect(pl.scope).toBe("library");
    expect(pl.name).toBe("我的私有歌单");
    expect(pl.tracks).toHaveLength(1);
    expect(seenUserTokens).toEqual(["my-private-user-token", "my-private-user-token"]);
  });

  it("falls back to SSR serialized-server-data HTML when anonymous JWT extraction fails", async () => {
    const ssrPayload = [
      {
        data: {
          sections: [
            {
              items: [
                {
                  itemKind: "playlistHeaderLockup",
                  title: "SSR 兜底歌单",
                  artwork: { dictionary: { url: "https://ssr/{w}x{h}bb.jpg" } },
                },
              ],
            },
            {
              items: [
                {
                  itemKind: "trackLockup",
                  title: "十年",
                  subtitleLinks: [{ title: "陈奕迅" }],
                  tertiaryLinks: [{ title: "黑白灰" }],
                  duration: 205000,
                  contentDescriptor: { identifiers: { storeAdamID: "ssr-99" } },
                },
              ],
            },
          ],
        },
      },
    ];

    const httpClient = makeMockHttp(async (url) => {
      if (url.includes("/cn/browse")) {
        return { data: `<html>no bundle here</html>` };
      }
      if (url.includes("/cn/playlist/pl.ssr1")) {
        return {
          data: `<html><body><script type="application/json" id="serialized-server-data">${JSON.stringify(
            ssrPayload,
          )}</script></body></html>`,
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const parser = new AppleMusicPlaylistParser({
      getConfig: () => baseConfig,
      httpClient,
    });

    const pl = await parser.parsePlaylist("https://music.apple.com/cn/playlist/pl.ssr1");
    expect(pl.name).toBe("SSR 兜底歌单");
    expect(pl.coverUrl).toBe("https://ssr/400x400bb.jpg");
    expect(pl.tracks).toHaveLength(1);
    expect(pl.tracks[0]).toMatchObject({
      id: "ssr-99",
      name: "十年",
      artist: "陈奕迅",
      album: "黑白灰",
      duration: 205,
    });
  });

  it("tests public catalog and optional library token connectivity", async () => {
    const token = makeJwt(3600);
    const httpClient = makeMockHttp(async (url, cfg) => {
      if (url.includes("/cn/browse")) {
        return { data: `<script src="/assets/index-test.js"></script>` };
      }
      if (url.includes("/assets/index-test.js")) {
        return { data: `"${token}"` };
      }
      if (url.includes("/v1/catalog/cn/charts")) {
        return { data: { results: {} } };
      }
      if (url.includes("/v1/me/library/playlists?limit=1")) {
        if (cfg?.headers?.["Music-User-Token"] === "valid-token") {
          return { data: { data: [] } };
        }
        const err: any = new Error("Forbidden");
        err.response = { status: 403 };
        throw err;
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const parser = new AppleMusicPlaylistParser({
      getConfig: () => baseConfig,
      httpClient,
    });

    const pubRes = await parser.testConnection({});
    expect(pubRes.ok).toBe(true);
    expect(pubRes.anonymousTokenOk).toBe(true);
    expect(pubRes.libraryTokenChecked).toBe(false);

    const validLib = await parser.testConnection({ mediaUserToken: "valid-token" });
    expect(validLib.ok).toBe(true);
    expect(validLib.libraryTokenOk).toBe(true);

    const badLib = await parser.testConnection({ mediaUserToken: "bad-token" });
    expect(badLib.ok).toBe(false);
    expect(badLib.libraryTokenOk).toBe(false);
  });

  it("parses catalog album (?ls) and single track (?i=) via amp-api", async () => {
    const token = makeJwt(3600);
    const httpClient = makeMockHttp(async (url, cfg) => {
      if (url.includes("/cn/browse")) {
        return { data: `<script src="/assets/index-alb.js"></script>` };
      }
      if (url.includes("/assets/index-alb.js")) {
        return { data: `"${token}"` };
      }
      if (url.includes("/v1/catalog/cn/albums/1676735354?")) {
        expect(cfg?.headers?.Authorization).toBe(`Bearer ${token}`);
        return {
          data: {
            data: [
              {
                id: "1676735354",
                attributes: {
                  name: "醜奴兒",
                  artistName: "草東沒有派對",
                  artwork: { url: "https://img/album/{w}x{h}bb.jpg" },
                },
                relationships: {
                  tracks: {
                    data: [
                      {
                        id: "1676735355",
                        attributes: {
                          name: "大風吹",
                          artistName: "草東沒有派對",
                          durationInMillis: 235000,
                        },
                      },
                      {
                        id: "1676735356",
                        attributes: {
                          name: "山海",
                          artistName: "草東沒有派對",
                          durationInMillis: 251000,
                        },
                      },
                    ],
                  },
                },
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const parser = new AppleMusicPlaylistParser({
      getConfig: () => baseConfig,
      httpClient,
    });

    const album = await parser.parseUrl(
      "https://music.apple.com/cn/album/%E9%86%9C%E5%A5%B4%E5%85%92/1676735354?ls",
    );
    expect(album.kind).toBe("album");
    expect(album.name).toBe("醜奴兒");
    expect(album.description).toBe("草東沒有派對");
    expect(album.coverUrl).toBe("https://img/album/400x400bb.jpg");
    expect(album.tracks).toHaveLength(2);
    expect(album.tracks[0]).toMatchObject({
      id: "1676735355",
      name: "大風吹",
      album: "醜奴兒",
      coverUrl: "https://img/album/400x400bb.jpg",
      duration: 235,
    });

    const single = await parser.parseUrl(
      "https://music.apple.com/cn/album/%E9%86%9C%E5%A5%B4%E5%85%92/1676735354?i=1676735356",
    );
    expect(single.kind).toBe("song");
    expect(single.name).toBe("山海");
    expect(single.tracks).toHaveLength(1);
    expect(single.tracks[0].id).toBe("1676735356");
  });

  it("falls back to SSR serialized-server-data for album when amp-api fails", async () => {
    const token = makeJwt(3600);
    const ssrPayload = [
      {
        data: {
          sections: [
            {
              itemKind: "containerHeader",
              title: "醜奴兒",
              subtitleLinks: [{ title: "草東沒有派對" }],
              artwork: { dictionary: { url: "https://img/ssr-album/{w}x{h}bb.jpg" } },
            },
            {
              itemKind: "trackLockup",
              title: "爛泥",
              subtitleLinks: [{ title: "草東沒有派對" }],
              duration: 158000,
              contentDescriptor: { identifiers: { storeAdamID: "1676735360" } },
            },
          ],
        },
      },
    ];
    const httpClient = makeMockHttp(async (url) => {
      if (url.includes("/cn/browse")) {
        return { data: `<script src="/assets/index-ssr.js"></script>` };
      }
      if (url.includes("/assets/index-ssr.js")) {
        return { data: `"${token}"` };
      }
      if (url.includes("/v1/catalog/cn/albums/1676735354")) {
        const err: any = new Error("Bad Gateway");
        err.response = { status: 502 };
        throw err;
      }
      if (url === "https://music.apple.com/cn/album/1676735354") {
        return {
          data: `<html><script id="serialized-server-data" type="application/json">${JSON.stringify(ssrPayload)}</script></html>`,
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const parser = new AppleMusicPlaylistParser({
      getConfig: () => baseConfig,
      httpClient,
    });

    const album = await parser.parseUrl(
      "https://music.apple.com/cn/album/%E9%86%9C%E5%A5%B4%E5%85%92/1676735354?ls",
    );
    expect(album.kind).toBe("album");
    expect(album.name).toBe("醜奴兒");
    expect(album.coverUrl).toBe("https://img/ssr-album/400x400bb.jpg");
    expect(album.tracks).toHaveLength(1);
    expect(album.tracks[0]).toMatchObject({
      id: "1676735360",
      name: "爛泥",
      album: "醜奴兒",
      duration: 158,
    });
  });
});

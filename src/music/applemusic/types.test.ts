import { describe, it, expect } from "vitest";
import { formatArtworkUrl, parseAppleMusicPlaylistUrl, parseAppleMusicUrl } from "./types.js";

describe("parseAppleMusicPlaylistUrl", () => {
  it("parses public user-shared playlist URL with slug (pl.u-)", () => {
    const ref = parseAppleMusicPlaylistUrl(
      "https://music.apple.com/cn/playlist/my-favorites/pl.u-11zBJ3oh8E2x9V",
    );
    expect(ref).toEqual({
      id: "pl.u-11zBJ3oh8E2x9V",
      storefront: "cn",
      scope: "catalog",
      url: "https://music.apple.com/cn/playlist/pl.u-11zBJ3oh8E2x9V",
    });
  });

  it("parses official editorial playlist URL without slug (pl.)", () => {
    const ref = parseAppleMusicPlaylistUrl(
      "https://music.apple.com/us/playlist/pl.f4d106fed2bd41149aaacabb233eb5eb",
    );
    expect(ref).toEqual({
      id: "pl.f4d106fed2bd41149aaacabb233eb5eb",
      storefront: "us",
      scope: "catalog",
      url: "https://music.apple.com/us/playlist/pl.f4d106fed2bd41149aaacabb233eb5eb",
    });
  });

  it("supports beta.music.apple.com and classical.music.apple.com hosts", () => {
    const beta = parseAppleMusicPlaylistUrl(
      "https://beta.music.apple.com/jp/playlist/jpop/pl.abc123",
    );
    expect(beta?.storefront).toBe("jp");
    expect(beta?.id).toBe("pl.abc123");

    const classical = parseAppleMusicPlaylistUrl(
      "https://classical.music.apple.com/gb/playlist/chopin/pl.classic99",
    );
    expect(classical?.storefront).toBe("gb");
    expect(classical?.id).toBe("pl.classic99");
  });

  it("parses private library playlist URLs with and without storefront", () => {
    const noSf = parseAppleMusicPlaylistUrl(
      "https://music.apple.com/library/playlist/p.MoV5802s7R9aB",
    );
    expect(noSf).toEqual({
      id: "p.MoV5802s7R9aB",
      storefront: "cn",
      scope: "library",
      url: "https://music.apple.com/library/playlist/p.MoV5802s7R9aB",
    });

    const withSf = parseAppleMusicPlaylistUrl(
      "https://music.apple.com/hk/library/playlist/p.AbCdEf123",
    );
    expect(withSf).toEqual({
      id: "p.AbCdEf123",
      storefront: "hk",
      scope: "library",
      url: "https://music.apple.com/hk/library/playlist/p.AbCdEf123",
    });
  });

  it("strips TeamSpeak [URL] BBCode and mobile share copy text", () => {
    const tsLink = parseAppleMusicPlaylistUrl(
      "[URL]https://music.apple.com/cn/playlist/%E5%91%A8%E6%9D%B0%E4%BC%A6/pl.u-abcDEF123[/URL]",
    );
    expect(tsLink?.id).toBe("pl.u-abcDEF123");
    expect(tsLink?.storefront).toBe("cn");

    const shareText = parseAppleMusicPlaylistUrl(
      "分享给你一个歌单「华语经典」：https://music.apple.com/tw/playlist/classic/pl.987654321。",
    );
    expect(shareText?.id).toBe("pl.987654321");
    expect(shareText?.storefront).toBe("tw");
  });

  it("returns null for non-playlist Apple Music URLs and unrelated URLs", () => {
    expect(
      parseAppleMusicPlaylistUrl("https://music.apple.com/cn/album/fantasy/123456"),
    ).toBeNull();
    expect(
      parseAppleMusicPlaylistUrl("https://music.apple.com/cn/song/qingtian/123456"),
    ).toBeNull();
    expect(
      parseAppleMusicPlaylistUrl("https://music.apple.com/cn/artist/jay-chou/300117743"),
    ).toBeNull();
    expect(
      parseAppleMusicPlaylistUrl("https://music.163.com/#/playlist?id=12345"),
    ).toBeNull();
    expect(parseAppleMusicPlaylistUrl("晴天 周杰伦")).toBeNull();
    expect(parseAppleMusicPlaylistUrl("")).toBeNull();
  });
});

describe("formatArtworkUrl", () => {
  it("replaces {w}, {h}, {c}, {f} placeholders", () => {
    expect(
      formatArtworkUrl("https://is1-ssl.mzstatic.com/image/thumb/img/{w}x{h}{c}.{f}", 300),
    ).toBe("https://is1-ssl.mzstatic.com/image/thumb/img/300x300bb.jpg");
    expect(
      formatArtworkUrl("https://is1-ssl.mzstatic.com/image/thumb/img/{w}x{h}bb.jpg"),
    ).toBe("https://is1-ssl.mzstatic.com/image/thumb/img/400x400bb.jpg");
    expect(formatArtworkUrl("")).toBe("");
  });
});

describe("parseAppleMusicUrl", () => {
  it("parses Apple Music album URL with ?ls query param and percent-encoded slug", () => {
    const ref = parseAppleMusicUrl(
      "https://music.apple.com/cn/album/%E9%86%9C%E5%A5%B4%E5%85%92/1676735354?ls",
    );
    expect(ref).toEqual({
      id: "1676735354",
      storefront: "cn",
      scope: "catalog",
      kind: "album",
      url: "https://music.apple.com/cn/album/1676735354",
    });
  });

  it("parses album URL without slug and BBCode / share text", () => {
    const bare = parseAppleMusicUrl("https://music.apple.com/us/album/1676735354");
    expect(bare).toEqual({
      id: "1676735354",
      storefront: "us",
      scope: "catalog",
      kind: "album",
      url: "https://music.apple.com/us/album/1676735354",
    });

    const bb = parseAppleMusicUrl(
      "[URL]https://music.apple.com/cn/album/%E9%86%9C%E5%A5%B4%E5%85%92/1676735354?ls[/URL]",
    );
    expect(bb?.kind).toBe("album");
    expect(bb?.id).toBe("1676735354");
  });

  it("parses album track link with ?i=<trackId> as song", () => {
    const song = parseAppleMusicUrl(
      "https://music.apple.com/cn/album/%E9%86%9C%E5%A5%B4%E5%85%92/1676735354?i=1676735355",
    );
    expect(song).toEqual({
      id: "1676735354",
      storefront: "cn",
      scope: "catalog",
      kind: "song",
      trackId: "1676735355",
      url: "https://music.apple.com/cn/album/1676735354?i=1676735355",
    });
  });

  it("still parses playlists with kind='playlist' and rejects artist/unrelated URLs", () => {
    const pl = parseAppleMusicUrl("https://music.apple.com/cn/playlist/test/pl.u-abc");
    expect(pl?.kind).toBe("playlist");
    expect(pl?.id).toBe("pl.u-abc");

    expect(parseAppleMusicUrl("https://music.apple.com/cn/artist/jay-chou/300117743")).toBeNull();
    expect(parseAppleMusicUrl("https://music.apple.com/cn/album/not-digits")).toBeNull();
  });
});

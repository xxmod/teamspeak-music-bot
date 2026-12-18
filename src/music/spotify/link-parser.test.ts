import { describe, it, expect, vi } from "vitest";
import type { AxiosInstance } from "axios";
import {
  parseSpotifyUrl,
  findSpotifyShortLink,
  isSpotifyInput,
  parseSpotifyEmbedHtml,
  SpotifyLinkParser,
  SpotifyParseError,
  isSpotifyDirectPlaybackReady,
} from "./link-parser.js";

const SAMPLE_PLAYLIST_ID = "37i9dQZF1DXcBWIGoYBM5M";
const SAMPLE_ALBUM_ID = "4aawyAB9vmqN3uQ7FjRGTy";
const SAMPLE_TRACK_ID = "4cOdK2wGLETKBW3PvgPWqT";

describe("parseSpotifyUrl", () => {
  it("parses open.spotify.com playlist, album, and track URLs", () => {
    expect(
      parseSpotifyUrl(`https://open.spotify.com/playlist/${SAMPLE_PLAYLIST_ID}?si=abcdef`),
    ).toEqual({
      type: "playlist",
      id: SAMPLE_PLAYLIST_ID,
      url: `https://open.spotify.com/playlist/${SAMPLE_PLAYLIST_ID}`,
    });

    expect(
      parseSpotifyUrl(`https://open.spotify.com/intl-zh/album/${SAMPLE_ALBUM_ID}?si=123`),
    ).toEqual({
      type: "album",
      id: SAMPLE_ALBUM_ID,
      url: `https://open.spotify.com/album/${SAMPLE_ALBUM_ID}`,
    });

    expect(
      parseSpotifyUrl(`https://play.spotify.com/embed/track/${SAMPLE_TRACK_ID}`),
    ).toEqual({
      type: "track",
      id: SAMPLE_TRACK_ID,
      url: `https://open.spotify.com/track/${SAMPLE_TRACK_ID}`,
    });
  });

  it("handles legacy /user/{name}/playlist/{id}, BBCode, share text, and Spotify URIs", () => {
    expect(
      parseSpotifyUrl(`分享给你：[URL]https://open.spotify.com/user/spotify/playlist/${SAMPLE_PLAYLIST_ID}[/URL]！`),
    ).toEqual({
      type: "playlist",
      id: SAMPLE_PLAYLIST_ID,
      url: `https://open.spotify.com/playlist/${SAMPLE_PLAYLIST_ID}`,
    });

    expect(parseSpotifyUrl(`spotify:track:${SAMPLE_TRACK_ID}`)).toEqual({
      type: "track",
      id: SAMPLE_TRACK_ID,
      url: `https://open.spotify.com/track/${SAMPLE_TRACK_ID}`,
    });

    expect(parseSpotifyUrl(`spotify:user:alice:playlist:${SAMPLE_PLAYLIST_ID}`)).toEqual({
      type: "playlist",
      id: SAMPLE_PLAYLIST_ID,
      url: `https://open.spotify.com/playlist/${SAMPLE_PLAYLIST_ID}`,
    });
  });

  it("rejects non-Spotify or unsupported URLs", () => {
    expect(parseSpotifyUrl("https://open.spotify.com/artist/0OdUWJ0sBjDrqHygGUXeCF")).toBeNull();
    expect(parseSpotifyUrl("https://music.apple.com/cn/playlist/test/pl.u-123")).toBeNull();
    expect(parseSpotifyUrl("周杰伦 晴天")).toBeNull();
  });
});

describe("findSpotifyShortLink & isSpotifyInput", () => {
  it("extracts spotify.link and spoti.fi short links", () => {
    expect(findSpotifyShortLink("快听这个 https://spotify.link/AbCdEf123！")).toBe(
      "https://spotify.link/AbCdEf123",
    );
    expect(findSpotifyShortLink("[URL]https://spoti.fi/3xyzABC[/URL]")).toBe(
      "https://spoti.fi/3xyzABC",
    );
    expect(isSpotifyInput("https://spotify.link/AbCdEf123")).toBe(true);
    expect(isSpotifyInput("https://example.com/playlist/123")).toBe(false);
  });
});

describe("parseSpotifyEmbedHtml", () => {
  it("parses playlist __NEXT_DATA__ with trackList and nbsp artist cleanup", () => {
    const nextData = {
      props: {
        pageProps: {
          state: {
            data: {
              entity: {
                type: "playlist",
                name: "Today's Top Hits",
                subtitle: "Spotify",
                coverArt: {
                  sources: [
                    { url: "https://i.scdn.co/small.jpg", width: 64, height: 64 },
                    { url: "https://i.scdn.co/large.jpg", width: 640, height: 640 },
                  ],
                },
                trackList: [
                  {
                    uri: `spotify:track:${SAMPLE_TRACK_ID}`,
                    title: "Never Gonna Give You Up",
                    subtitle: "Rick\u00a0Astley",
                    duration: 213573,
                  },
                ],
              },
            },
          },
        },
      },
    };
    const html = `<html><head></head><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`;
    const parsed = parseSpotifyEmbedHtml(html, {
      type: "playlist",
      id: SAMPLE_PLAYLIST_ID,
      url: `https://open.spotify.com/playlist/${SAMPLE_PLAYLIST_ID}`,
    });

    expect(parsed).toMatchObject({
      type: "playlist",
      id: SAMPLE_PLAYLIST_ID,
      name: "Today's Top Hits",
      coverUrl: "https://i.scdn.co/large.jpg",
      source: "embed",
      truncated: false,
      songCount: 1,
    });
    expect(parsed?.tracks).toEqual([
      {
        id: SAMPLE_TRACK_ID,
        name: "Never Gonna Give You Up",
        artist: "Rick Astley",
        album: "",
        duration: 214,
        coverUrl: "",
      },
    ]);
  });

  it("parses single track via __NEXT_DATA__ and falls back to og:meta when missing", () => {
    const html = `
      <html><head>
        <meta property="og:title" content="Yellow" />
        <meta property="og:description" content="Listen to Yellow on Spotify. Coldplay · Song · 2000." />
        <meta property="og:image" content="https://i.scdn.co/yellow.jpg" />
      </head><body></body></html>
    `;
    const parsed = parseSpotifyEmbedHtml(html, {
      type: "track",
      id: SAMPLE_TRACK_ID,
      url: `https://open.spotify.com/track/${SAMPLE_TRACK_ID}`,
    });
    expect(parsed).toMatchObject({
      type: "track",
      name: "Yellow",
      coverUrl: "https://i.scdn.co/yellow.jpg",
      songCount: 1,
      tracks: [
        {
          id: SAMPLE_TRACK_ID,
          name: "Yellow",
          artist: "Coldplay",
          coverUrl: "https://i.scdn.co/yellow.jpg",
        },
      ],
    });
  });
});

describe("SpotifyLinkParser", () => {
  const makeEmbedHtml = (name: string) =>
    `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: {
        pageProps: {
          state: {
            data: {
              entity: {
                type: "playlist",
                name,
                trackList: [
                  {
                    uri: `spotify:track:${SAMPLE_TRACK_ID}`,
                    title: "Embed Song",
                    subtitle: "Embed Artist",
                    duration: 180000,
                  },
                ],
              },
            },
          },
        },
      },
    })}</script>`;

  it("prefers Web API when creds exist, and falls back to Embed when Web API returns empty", async () => {
    const httpGet = vi.fn().mockResolvedValue({ status: 200, data: makeEmbedHtml("Editorial Mix") });
    const webApi = {
      hasCreds: vi.fn().mockReturnValue(true),
      getTrack: vi.fn(),
      getPlaylistDetail: vi.fn().mockResolvedValue({
        id: SAMPLE_PLAYLIST_ID,
        name: "API Playlist",
        description: "Desc",
        coverUrl: "https://i.scdn.co/api.jpg",
        songCount: 1,
      }),
      getPlaylistTracks: vi.fn().mockResolvedValue([
        {
          id: SAMPLE_TRACK_ID,
          name: "API Song",
          artist: "API Artist",
          album: "API Album",
          duration: 200,
          coverUrl: "https://i.scdn.co/song.jpg",
          platform: "spotify" as const,
        },
      ]),
      getAlbumDetailWithTracks: vi.fn(),
    };

    const parser = new SpotifyLinkParser({
      webApi,
      getConfig: () => undefined,
      http: { get: httpGet } as unknown as AxiosInstance,
    });

    const apiRes = await parser.parse(`https://open.spotify.com/playlist/${SAMPLE_PLAYLIST_ID}`);
    expect(apiRes.source).toBe("webapi");
    expect(apiRes.name).toBe("API Playlist");
    expect(httpGet).not.toHaveBeenCalled();

    // Now simulate Web API returning empty (e.g. restricted editorial playlist) -> fallback to embed
    webApi.getPlaylistDetail.mockResolvedValueOnce(null);
    webApi.getPlaylistTracks.mockResolvedValueOnce([]);
    const fallbackRes = await parser.parse(`https://open.spotify.com/playlist/${SAMPLE_PLAYLIST_ID}`);
    expect(fallbackRes.source).toBe("embed");
    expect(fallbackRes.name).toBe("Editorial Mix");
    expect(httpGet).toHaveBeenCalledTimes(1);
  });

  it("resolves spotify.link redirects and surfaces 404 / network errors cleanly", async () => {
    const httpGet = vi
      .fn()
      .mockResolvedValueOnce({
        status: 302,
        headers: { location: `https://open.spotify.com/playlist/${SAMPLE_PLAYLIST_ID}` },
        data: "",
      })
      .mockResolvedValueOnce({
        status: 200,
        headers: {},
        data: makeEmbedHtml("Short Link Mix"),
      });

    const parser = new SpotifyLinkParser({
      getConfig: () => undefined,
      http: { get: httpGet } as unknown as AxiosInstance,
    });

    const res = await parser.parse("https://spotify.link/abc123");
    expect(res.id).toBe(SAMPLE_PLAYLIST_ID);
    expect(res.name).toBe("Short Link Mix");

    httpGet.mockResolvedValueOnce({ status: 404, headers: {}, data: "Not Found" });
    await expect(
      parser.parse(`https://open.spotify.com/playlist/${SAMPLE_PLAYLIST_ID}`),
    ).rejects.toMatchObject({ statusCode: 404, code: "NOT_FOUND" });

    httpGet.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    await expect(
      parser.parse(`https://open.spotify.com/playlist/${SAMPLE_PLAYLIST_ID}`),
    ).rejects.toBeInstanceOf(SpotifyParseError);
  });
});

describe("isSpotifyDirectPlaybackReady", () => {
  const base = {
    enabled: true,
    backend: "auto" as const,
    clientId: "cid",
    clientSecret: "csec",
    deviceName: "TS",
    bitrate: 320,
    proxyUrl: "",
  };

  it("returns false when disabled or no binary is present", () => {
    expect(
      isSpotifyDirectPlaybackReady(
        { spotify: { ...base, enabled: false } },
        { isAuthorized: () => true },
        { goPresent: () => true, rustPresent: () => true },
      ),
    ).toBe(false);

    expect(
      isSpotifyDirectPlaybackReady(
        { spotify: base },
        { isAuthorized: () => true },
        { goPresent: () => false, rustPresent: () => false },
      ),
    ).toBe(false);
  });

  it("requires OAuth authorization for Rust librespot, but not for go-librespot", () => {
    expect(
      isSpotifyDirectPlaybackReady(
        { spotify: { ...base, backend: "librespot" } },
        { isAuthorized: () => false },
        { goPresent: () => false, rustPresent: () => true },
      ),
    ).toBe(false);

    expect(
      isSpotifyDirectPlaybackReady(
        { spotify: { ...base, backend: "librespot" } },
        { isAuthorized: () => true },
        { goPresent: () => false, rustPresent: () => true },
      ),
    ).toBe(true);
  });
});

import type { Song } from "../provider.js";
import type { AppleMusicMatchPlatform } from "../../data/config.js";

export type AppleMusicPlaylistScope = "catalog" | "library";
export type AppleMusicResourceType = "playlist" | "album" | "song";

export interface AppleMusicPlaylistRef {
  id: string;
  storefront: string;
  scope: AppleMusicPlaylistScope;
  url: string;
}

export interface AppleMusicResourceRef extends AppleMusicPlaylistRef {
  kind: AppleMusicResourceType;
  /** Present when an album share link carries `?i=<trackId>` pointing to a single song. */
  trackId?: string;
}

export interface AppleMusicTrack {
  id: string;
  name: string;
  artist: string;
  album: string;
  /** Duration in seconds (0 if unknown). */
  duration: number;
  coverUrl: string;
  isrc?: string;
}

export interface AppleMusicPlaylistData {
  id: string;
  name: string;
  description: string;
  coverUrl: string;
  songCount: number;
  storefront: string;
  scope: AppleMusicPlaylistScope;
  kind?: AppleMusicResourceType;
  tracks: AppleMusicTrack[];
}

export interface TrackMatchResult {
  song: Song;
  platform: AppleMusicMatchPlatform;
  score: number;
  isTrial: boolean;
}

export interface AppleMusicTestResult {
  ok: boolean;
  storefront?: string;
  anonymousTokenOk?: boolean;
  libraryTokenChecked?: boolean;
  libraryTokenOk?: boolean;
  message?: string;
  error?: string;
}

const ALLOWED_APPLE_MUSIC_HOSTS = new Set([
  "music.apple.com",
  "beta.music.apple.com",
  "classical.music.apple.com",
]);

/** Drop TeamSpeak [URL]...[/URL] BBCode wrappers around pasted links. */
function stripUrlBBCode(text: string): string {
  return text.replace(/\[\/?url(?:=[^\]]*)?\]/gi, " ");
}

/**
 * Extract an Apple Music playlist reference from a raw URL, TeamSpeak BBCode
 * link, or mobile share copy.
 *
 * Supported forms:
 * - Public catalog playlists:
 *   https://music.apple.com/{storefront}/playlist/{slug?}/{pl.xxx}
 *   (covers pl.u-xxx user-shared playlists and pl.xxx editorial playlists;
 *    also accepts beta.music.apple.com and classical.music.apple.com)
 * - Private library playlists:
 *   https://music.apple.com/(?:{storefront}/)?library/playlist/{p.xxx}
 *
 * Non-playlist URLs (song, album, artist, station, etc.) return null.
 */
export function parseAppleMusicPlaylistUrl(raw: string): AppleMusicPlaylistRef | null {
  const cleaned = stripUrlBBCode(raw ?? "").trim();
  if (!cleaned) return null;

  const urlMatch = /https?:\/\/(?:(?:beta|classical)\.)?music\.apple\.com\/[^\s<>"'\]]+/i.exec(
    cleaned,
  );
  if (!urlMatch) return null;

  // Strip trailing share-text punctuation that is never part of a playlist ID.
  const candidateUrl = urlMatch[0].replace(/[.,;!?)\]}>》】）"'`。，！？；：]+$/u, "");

  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_APPLE_MUSIC_HOSTS.has(host)) return null;

  const segments = parsed.pathname
    .split("/")
    .map((s) => {
      try {
        return decodeURIComponent(s).trim();
      } catch {
        return s.trim();
      }
    })
    .filter(Boolean);

  // Private library playlist:
  //   /library/playlist/{p.xxx}
  //   /{storefront}/library/playlist/{p.xxx}
  if (
    segments.length >= 3 &&
    segments[0].toLowerCase() === "library" &&
    segments[1].toLowerCase() === "playlist"
  ) {
    const id = segments[2];
    if (!/^p\.[A-Za-z0-9._-]+$/i.test(id)) return null;
    return {
      id,
      storefront: "cn",
      scope: "library",
      url: `https://${host}/library/playlist/${encodeURIComponent(id)}`,
    };
  }

  if (
    segments.length >= 4 &&
    /^[a-z]{2}$/i.test(segments[0]) &&
    segments[1].toLowerCase() === "library" &&
    segments[2].toLowerCase() === "playlist"
  ) {
    const storefront = segments[0].toLowerCase();
    const id = segments[3];
    if (!/^p\.[A-Za-z0-9._-]+$/i.test(id)) return null;
    return {
      id,
      storefront,
      scope: "library",
      url: `https://${host}/${storefront}/library/playlist/${encodeURIComponent(id)}`,
    };
  }

  // Public catalog playlist:
  //   /{storefront}/playlist/{pl.xxx}
  //   /{storefront}/playlist/{slug}/{pl.xxx}
  if (
    segments.length >= 3 &&
    /^[a-z]{2}$/i.test(segments[0]) &&
    segments[1].toLowerCase() === "playlist"
  ) {
    const storefront = segments[0].toLowerCase();
    const id = segments.length >= 4 ? segments[3] : segments[2];
    if (!/^pl\.[A-Za-z0-9._-]+$/i.test(id)) return null;
    return {
      id,
      storefront,
      scope: "catalog",
      url: `https://${host}/${storefront}/playlist/${encodeURIComponent(id)}`,
    };
  }

  return null;
}

/**
 * Extract an Apple Music playlist, album, or album-track (`?i=<id>`) reference
 * from a raw URL, TeamSpeak BBCode link, or mobile share copy.
 *
 * Supported forms:
 * - Public catalog playlists:
 *   https://music.apple.com/{storefront}/playlist/{slug?}/{pl.xxx}
 * - Private library playlists:
 *   https://music.apple.com/(?:{storefront}/)?library/playlist/{p.xxx}
 * - Public catalog albums (and `?i=<trackId>` single-track share links):
 *   https://music.apple.com/{storefront}/album/{slug?}/{digits}(?ls|?i={digits})
 */
export function parseAppleMusicUrl(raw: string): AppleMusicResourceRef | null {
  const playlistRef = parseAppleMusicPlaylistUrl(raw);
  if (playlistRef) {
    return {
      ...playlistRef,
      kind: "playlist",
    };
  }

  const cleaned = stripUrlBBCode(raw ?? "").trim();
  if (!cleaned) return null;

  const urlMatch = /https?:\/\/(?:(?:beta|classical)\.)?music\.apple\.com\/[^\s<>"'\]]+/i.exec(
    cleaned,
  );
  if (!urlMatch) return null;

  const candidateUrl = urlMatch[0].replace(/[.,;!?)\]}>》】）"'`。，！？；：]+$/u, "");

  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_APPLE_MUSIC_HOSTS.has(host)) return null;

  const segments = parsed.pathname
    .split("/")
    .map((s) => {
      try {
        return decodeURIComponent(s).trim();
      } catch {
        return s.trim();
      }
    })
    .filter(Boolean);

  // Public catalog album (or song link inside album via ?i=<trackId>):
  //   /{storefront}/album/{digits}
  //   /{storefront}/album/{slug}/{digits}
  if (
    segments.length >= 3 &&
    /^[a-z]{2}$/i.test(segments[0]) &&
    segments[1].toLowerCase() === "album"
  ) {
    const storefront = segments[0].toLowerCase();
    const id = segments.length >= 4 ? segments[3] : segments[2];
    if (!/^\d+$/.test(id)) return null;

    const rawTrackId = parsed.searchParams.get("i")?.trim() ?? "";
    const trackId = /^\d+$/.test(rawTrackId) ? rawTrackId : undefined;
    const baseUrl = `https://${host}/${storefront}/album/${id}`;
    return {
      id,
      storefront,
      scope: "catalog",
      kind: trackId ? "song" : "album",
      ...(trackId ? { trackId } : {}),
      url: trackId ? `${baseUrl}?i=${trackId}` : baseUrl,
    };
  }

  return null;
}

/**
 * Format an Apple Music artwork URL template (e.g. `.../{w}x{h}bb.jpg` or
 * `.../{w}x{h}{c}.{f}`) into a concrete image URL.
 */
export function formatArtworkUrl(templateUrl: string, size = 400): string {
  if (!templateUrl || typeof templateUrl !== "string") return "";
  const clamped = Number.isFinite(size) && size > 0 ? Math.round(size) : 400;
  return templateUrl
    .trim()
    .replace(/\{w\}/gi, String(clamped))
    .replace(/\{h\}/gi, String(clamped))
    .replace(/\{c\}/gi, "bb")
    .replace(/\{f\}/gi, "jpg");
}

/** Music source platforms. Track and collection IDs are opaque strings. */
export type Platform =
  | "netease"
  | "qq"
  | "bilibili"
  | "youtube"
  | "local"
  | "kugou"
  | "spotify"
  | "jellyfin"
  | "subsonic";

export interface PlaybackHttpHeaders {
  userAgent: string;
  accept: string;
}

export interface Song {
  id: string;
  name: string;
  artist: string;
  album: string;
  duration: number; // seconds
  coverUrl: string;
  platform: Platform;
  /** VIP / copyright-restricted: non-VIP users can only play a trial fragment
   *  (NetEase fee=1 VIP / fee=4 album-only, or QQ pay.payplay/paytrackprice=1). */
  vip?: boolean;
  requestedBy?: string;
  requestedById?: string;
}

export interface SongWithUrl extends Song {
  url: string;
}

/** getSongUrl 解析结果。trialDuration 缺省 = 完整可播放（VIP 账号 / 免费曲）。 */
export interface SongUrlResult {
  url: string;
  httpHeaders?: PlaybackHttpHeaders;
  /** Quality used to build this URL, including the provider's resolved default. */
  quality?: string;
  /** 试听片段时长（秒）。VIP/免费曲为 undefined → 调用方回退完整 duration。 */
  trialDuration?: number;
}

export interface Playlist {
  id: string;
  name: string;
  coverUrl: string;
  songCount: number;
  platform: Platform;
  editable?: boolean;
}

export interface PlaylistDetail {
  id: string;
  name: string;
  description: string;
  coverUrl: string;
  songCount: number;
}

export interface Album {
  id: string;
  name: string;
  artist: string;
  coverUrl: string;
  songCount: number;
  platform: Platform;
}

/** An artist / singer entity. Sources with an artist catalogue expose
 *  these (NetEase, QQ, Subsonic); the others leave `SearchResult.artists` absent
 *  and leave the optional provider methods unimplemented. */
export interface Artist {
  id: string;
  name: string;
  avatarUrl: string;
  platform: Platform;
  /** Alternate names / romanizations (NetEase alias, QQ other_name). */
  aliases?: string[];
  songCount?: number;
  albumCount?: number;
}

export interface ArtistDetail extends Artist {
  /** Short biography, when the source provides one. */
  description?: string;
}

/** One page of an artist's COMPLETE catalogue (the "全部歌曲" list), as opposed
 *  to `getArtistSongs`, which only ever returns the hot top-N. */
export interface ArtistSongPage {
  songs: Song[];
  /** Total tracks the source reports for this artist (best effort). */
  total: number;
  hasMore: boolean;
}

export interface LyricLine {
  time: number; // seconds
  text: string;
  translation?: string;
  synced?: boolean; // When false, time is 0 and clients render the lyrics without highlighting.
}

export interface SearchResult {
  songs: Song[];
  playlists: Playlist[];
  albums: Album[];
  /** Present only for sources with an artist entity. */
  artists?: Artist[];
}

export interface QrCodeResult {
  qrUrl: string;
  qrImg?: string; // base64 data URL of QR image
  key: string;
}

export interface AuthStatus {
  loggedIn: boolean;
  nickname?: string;
  avatarUrl?: string;
}

export interface SongUrlRequestOptions {
  /** CDN hosts that already failed around this playback position (where supported). */
  avoidHosts?: ReadonlySet<string>;
  /** Bypass cached URLs when renewing an interrupted stream. */
  refresh?: boolean;
}

export interface SongUrlFailureDetails {
  platform: Platform;
  songId: string;
  code: string;
  message: string;
  upstream?: unknown;
}

export class SongUrlUnavailable extends Error {
  readonly failure: SongUrlFailureDetails;

  constructor(failure: SongUrlFailureDetails) {
    super(failure.message);
    this.name = "SongUrlUnavailable";
    this.failure = failure;
  }
}

export interface MusicProvider {
  readonly platform: Platform;

  search(query: string, limit?: number, offset?: number): Promise<SearchResult>;
  getSongUrl(songId: string, quality?: string, options?: SongUrlRequestOptions): Promise<SongUrlResult | null>;
  setQuality(quality: string): void;
  getQuality(): string;
  getSongDetail(songId: string): Promise<Song | null>;
  getPlaylistSongs(playlistId: string): Promise<Song[]>;
  getRecommendPlaylists(cookieOverride?: string): Promise<Playlist[]>;
  getAlbumSongs(albumId: string): Promise<Song[]>;
  getLyrics(songId: string): Promise<LyricLine[]>;
  getQrCode(): Promise<QrCodeResult>;
  checkQrCodeStatus(
    key: string
  ): Promise<"waiting" | "scanned" | "confirmed" | "expired">;
  loginWithSms?(phone: string, code: string): Promise<boolean>;
  sendSmsCode?(phone: string): Promise<boolean>;
  setCookie(cookie: string): void;
  getCookie(): string;
  getAuthStatus(): Promise<AuthStatus>;
  getPersonalFm?(cookieOverride?: string): Promise<Song[]>;
  getDailyRecommendSongs?(cookieOverride?: string): Promise<Song[]>;
  getUserPlaylists?(cookieOverride?: string): Promise<Playlist[]>;
  getPlaylistDetail?(playlistId: string): Promise<PlaylistDetail | null>;
  checkQrCodeForCookie?(
    key: string
  ): Promise<{ status: "waiting" | "scanned" | "confirmed" | "expired"; cookie?: string }>;
  likeSong?(songId: string, like: boolean, cookieOverride?: string): Promise<boolean>;
  addSongToPlaylist?(playlistId: string, songId: string, cookieOverride?: string): Promise<boolean>;
  getArtistDetail?(artistId: string): Promise<ArtistDetail | null>;
  /** The artist's most popular tracks, best-first. */
  getArtistSongs?(artistId: string, limit?: number): Promise<Song[]>;
  /** One page of the artist's full catalogue, best-first. Sources that can only
   *  expose a fixed top-N list leave this unimplemented (the route then 501s and
   *  the web hides the "全部歌曲" section). */
  getArtistAllSongs?(
    artistId: string,
    offset?: number,
    limit?: number
  ): Promise<ArtistSongPage>;
  getArtistAlbums?(artistId: string, limit?: number): Promise<Album[]>;
  /**
   * 上报播放记录到音乐平台（网易云 /scrobble，B站 /x/click-interface/web/heartbeat 等）。
   * @param songId 歌曲ID
   * @param timeSec 已播放秒数
   * @param cookieOverride 用户个人Cookie覆盖
   */
  scrobble?(songId: string, timeSec: number, cookieOverride?: string): Promise<boolean>;
}


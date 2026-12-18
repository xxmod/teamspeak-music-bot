import type { MusicProvider } from "../provider.js";
import type {
  AppleMusicConfig,
  AppleMusicMatchPlatform,
  BotConfig,
} from "../../data/config.js";
import type { Logger } from "../../logger.js";
import { AppleMusicPlaylistParser } from "./parser.js";
import { CrossPlatformTrackMatcher } from "./matcher.js";
import type {
  AppleMusicPlaylistData,
  AppleMusicTestResult,
  AppleMusicTrack,
  TrackMatchResult,
} from "./types.js";

export interface AppleMusicServiceOptions {
  providers: Partial<Record<AppleMusicMatchPlatform, MusicProvider>>;
  getConfig: () => BotConfig;
  logger?: Logger;
  parser?: AppleMusicPlaylistParser;
  matcher?: CrossPlatformTrackMatcher;
}

/**
 * Facade combining Apple Music playlist parsing and cross-platform track matching.
 * Zero MusicProvider / Platform enum intrusion.
 */
export class AppleMusicPlaylistService {
  private readonly parser: AppleMusicPlaylistParser;
  private readonly matcher: CrossPlatformTrackMatcher;
  private lastMatchOrderKey = "";

  constructor(options: AppleMusicServiceOptions) {
    this.parser =
      options.parser ??
      new AppleMusicPlaylistParser({
        getConfig: () => options.getConfig().appleMusic,
        logger: options.logger?.child({ component: "applemusic-parser" }),
      });
    this.matcher =
      options.matcher ??
      new CrossPlatformTrackMatcher({
        providers: options.providers,
        getConfig: options.getConfig,
        logger: options.logger?.child({ component: "applemusic-matcher" }),
      });
    this.lastMatchOrderKey = (options.getConfig().appleMusic?.matchOrder ?? []).join(",");
  }

  parsePlaylist(url: string): Promise<AppleMusicPlaylistData> {
    return this.parser.parsePlaylist(url);
  }

  parseUrl(url: string): Promise<AppleMusicPlaylistData> {
    return this.parser.parseUrl(url);
  }

  matchTrack(
    track: AppleMusicTrack,
    options?: { verifyPlayable?: boolean },
  ): Promise<TrackMatchResult | null> {
    return this.matcher.matchTrack(track, options);
  }

  testConnection(
    candidate?: Partial<AppleMusicConfig> & { clearMediaUserToken?: boolean },
  ): Promise<AppleMusicTestResult> {
    return this.parser.testConnection(candidate);
  }

  configure(cfg: AppleMusicConfig): void {
    this.parser.configure(cfg);
    const nextOrderKey = (cfg.matchOrder ?? []).join(",");
    if (nextOrderKey !== this.lastMatchOrderKey) {
      this.lastMatchOrderKey = nextOrderKey;
      this.matcher.clearCache();
    }
  }

  clearCache(): void {
    this.matcher.clearCache();
  }
}

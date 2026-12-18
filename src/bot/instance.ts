import { EventEmitter } from "node:events";
import {
  TS3Client,
  type TS3ClientOptions,
  type TS3PluginCommand,
  type TS3TextMessage,
  type TS3VoiceActivity,
  type TS3VoiceSendFailure,
} from "../ts-protocol/client.js";
import { OpenProtocolManager } from "../ts-protocol/open-protocol.js";
import { AudioPlayer } from "../audio/player.js";
import { PlayQueue, PlayMode, type QueuedSong } from "../audio/queue.js";
import { analyzeAudioLoudness, BACKGROUND_ANALYZE_SECONDS } from "../audio/normalizer.js";
import { SongUrlUnavailable, toPlayFailure, type MusicProvider, type Platform, type PlayFailure, type Song, type SongUrlResult } from "../music/provider.js";
import {
  parseCommand,
  canRunCommand,
  type ParsedCommand,
} from "./commands.js";
import {
  parseSongRef,
  parseSelectionIndex,
  parsePlaylistRef,
  parseAppleMusicPlaylistUrl,
  parseAppleMusicUrl,
  isSpotifyInput,
  findShareShortLink,
  resolveShareLink,
} from "./song-ref.js";
import type {
  AppleMusicPlaylistService,
  AppleMusicTrack,
} from "../music/applemusic/index.js";
import type { AppleMusicMatchPlatform } from "../data/config.js";
import { splitTextIntoChunks } from "./text-chunk.js";
import type { Logger } from "../logger.js";
import { SHARED_QUEUE_OWNER, type BotDatabase, type ProfileConfig, type StoredSong } from "../data/database.js";
import {
  isProviderEnabled,
  defaultPlatform,
  type BotConfig,
  type SpotifyConfig,
  type VoiceDuckingConfig,
} from "../data/config.js";
import type { JellyfinPlaybackReporter } from "../music/jellyfin.js";
import type { SubsonicProvider } from "../music/subsonic.js";
import { BotProfileManager } from "./profile.js";
import type { AvatarStore } from "../data/avatars.js";
import {
  decideOccupancyAction,
  occupancyFromClientList,
  shouldResumeOnReturn,
} from "./auto-pause.js";
import { isSpotifyUri } from "../music/spotify/webapi.js";
import type { SpotifyProvider } from "../music/spotify/provider.js";
import {
  SpotifyLinkParser,
  type SpotifyParsedTrack,
  type SpotifyResourceType,
} from "../music/spotify/link-parser.js";
import path from "node:path";
import { SpotifyController } from "../music/spotify/controller.js";
import type { SpotifyTrackEndedEvent } from "../music/spotify/backend.js";
import type { SpotifyOAuth } from "../music/spotify/spotify-oauth.js";
import { VoiceDuckingController } from "./voice-ducking.js";
import {
  ManagedVoiceClientRegistry,
  type ManagedVoiceClientOwnerToken,
  type ManagedVoiceClientScope,
} from "./managed-voice-clients.js";

/** Reply sent when a non-admin invokes an admin-only chat command. */
export const COMMAND_DENIED_MESSAGE = "⛔ 需要管理员权限（该命令仅限管理员服务器组）";

async function startTrackForCommand(bot: BotInstance, song: QueuedSong | null): Promise<string | undefined> {
  if (!song) return "No track to play";
  let reason: string | undefined;
  const started = await bot.resolveAndPlay(song, failure => { reason = failure.message; });
  if (!started) return reason ? `Cannot play: ${song.name} — ${reason}` : `Cannot play: ${song.name}`;
}

/** Maps the persisted / command-line play-mode string to the PlayMode enum.
 *  Shared by the !mode command and the restart-restore path (#125). */
const PLAY_MODE_BY_VALUE: Record<string, PlayMode> = {
  seq: PlayMode.Sequential,
  loop: PlayMode.Loop,
  random: PlayMode.Random,
  rloop: PlayMode.RandomLoop,
};

// Keep a disconnected bot id classified as managed briefly so UDP packets
// already in flight cannot make another local bot duck during teardown.
const MANAGED_VOICE_CLIENT_RELEASE_GRACE_MS = 1_000;
const SUBSONIC_SCROBBLE_MIN_MS = 30_000;
const SUBSONIC_SCROBBLE_MAX_MS = 4 * 60_000;

interface ResolvedPlayback {
  song: QueuedSong;
  url: string;
  quality?: string;
  isTrial: boolean;
  scrobble?: {
    report: (submission: boolean) => Promise<void>;
    listenedMs: number;
    thresholdMs: number;
    nowPlaying?: Promise<void>;
  };
}

/** Fallback message when Spotify audio can't be served (backend unavailable
 *  OR a per-track playTrack failure against a dead/failed sidecar). */
const SPOTIFY_UNAVAILABLE_MESSAGE =
  "⚠️ Spotify 播放尚未启用（需要 librespot 音频后端，将在后续版本支持）。";

/** FNV-1a deterministic string hash (unsigned 32-bit). Stable across restarts
 *  and processes, unlike a random/insertion-order value — used to derive
 *  per-bot go-librespot ports. */
function stableHash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * STABLE per-bot go-librespot ports derived from the bot id, kept fixed across
 * restarts. The two ranges (37xx / 87xx) are disjoint so a single bot's API and
 * callback ports never clash with each other.
 *
 * NOTE: the hash (`% 1000`) only REDUCES collisions between bots — it does NOT
 * guarantee uniqueness. Two Spotify-enabled bots whose ids collide mod 1000
 * (birthday-bound: likely well below 1000 bots) get IDENTICAL ports; the second
 * bot's go-librespot sidecar then fails to bind 127.0.0.1:<apiPort>, start()
 * throws, and that bot's Spotify stays permanently unavailable. Proper fix (out
 * of scope here): assign each Spotify-enabled bot a unique free port —
 * manager-coordinated allocation or bind-retry on EADDRINUSE — instead of a
 * pure hash.
 */
export function spotifyPortsForBotId(id: string): { apiPort: number; callbackPort: number } {
  const off = stableHash(id) % 1000;
  return { apiPort: 3700 + off, callbackPort: 8700 + off };
}

export interface BotInstanceOptions {
  id: string;
  name: string;
  tsOptions: TS3ClientOptions;
  neteaseProvider: MusicProvider;
  qqProvider: MusicProvider;
  bilibiliProvider: MusicProvider;
  youtubeProvider: MusicProvider;
  localProvider?: MusicProvider;
  kugouProvider?: MusicProvider;
  spotifyProvider?: MusicProvider;
  jellyfinProvider?: MusicProvider;
  appleMusicService?: AppleMusicPlaylistService;
  spotifyLinkParser?: SpotifyLinkParser;
  subsonicProvider?: SubsonicProvider;
  database: BotDatabase;
  config: BotConfig;
  logger: Logger;
  avatarStore: AvatarStore;
  /** Shared across one manager so its bots do not trigger one another. */
  managedVoiceClients?: ManagedVoiceClientRegistry;
  /** Base dir (under DATA_DIR) for per-bot go-librespot work/config trees. */
  spotifyDataDir?: string;
  /** Process-wide shared Spotify OAuth (single account); injected into the
   *  SpotifyController so web-login authorization is visible to playback (C3.1). */
  spotifyOAuth?: SpotifyOAuth;
  /** Test seam: build a fake controller instead of a real go-librespot one. */
  spotifyControllerFactory?: (o: {
    config: SpotifyConfig;
    workDir: string;
    configDir: string;
    logger: Logger;
    instanceId: string;
    apiPort: number;
    callbackPort: number;
    oauth?: SpotifyOAuth;
  }) => SpotifyController;
}

export interface AppleMusicImportResult {
  ok: boolean;
  message: string;
  playlistName: string;
  totalCount: number;
  matchedCount: number;
  unmatchedCount: number;
  backgroundPending: number;
  breakdown: Record<AppleMusicMatchPlatform, number>;
}

export interface AppleMusicTrackActionResult {
  ok: boolean;
  message: string;
  matchedSong?: Song;
}

export interface SpotifyImportResult extends AppleMusicImportResult {
  playbackMode: "direct" | "cross-platform";
  resourceType?: SpotifyResourceType;
}

export interface SpotifyTrackActionResult extends AppleMusicTrackActionResult {
  playbackMode?: "direct" | "cross-platform";
}

const APPLE_MUSIC_SYNC_THRESHOLD = 15;
const APPLE_MUSIC_BG_CONCURRENCY = 3;
const APPLE_MUSIC_BG_BATCH_DELAY_MS = 150;
const APPLE_MUSIC_PLATFORM_LABELS: Record<AppleMusicMatchPlatform, string> = {
  netease: "网易云",
  qq: "QQ",
  kugou: "酷狗",
};

function formatAppleMusicBreakdown(breakdown: Record<AppleMusicMatchPlatform, number>): string {
  const parts: string[] = [];
  for (const p of ["netease", "qq", "kugou"] as const) {
    if (breakdown[p] > 0) {
      parts.push(`${APPLE_MUSIC_PLATFORM_LABELS[p]} ${breakdown[p]}`);
    }
  }
  return parts.join(" / ");
}

export interface BotStatus {
  id: string;
  name: string;
  connected: boolean;
  playing: boolean;
  paused: boolean;
  currentSong: QueuedSong | null;
  queueSize: number;
  volume: number;
  playMode: PlayMode;
  elapsed: number; // ground truth elapsed seconds from frame count
  /** 当前曲实际播放时长（秒）。试听片段=试听秒数；完整曲=duration。缺失时前端回退 currentSong.duration。 */
  effectiveDuration?: number;
}

async function sendTextReply(
  tsClient: Pick<TS3Client, "sendTextMessage">,
  msg: TS3TextMessage,
  text: string,
): Promise<void> {
  if (msg.targetMode === 1) {
    const targetClientId = Number(msg.invokerId);
    if (Number.isInteger(targetClientId) && targetClientId > 0) {
      await tsClient.sendTextMessage(text, 1, targetClientId);
    }
    return;
  }
  await tsClient.sendTextMessage(text);
}

export class BotInstance extends EventEmitter {
  readonly id: string;
  name: string;

  private tsClient: TS3Client;
  private openProtocol: OpenProtocolManager;
  private player: AudioPlayer;
  private voiceDucking: VoiceDuckingController;
  private managedVoiceClients: ManagedVoiceClientRegistry;
  private readonly configuredVoiceServerScope: ManagedVoiceClientScope;
  private voiceServerScope: ManagedVoiceClientScope;
  private registeredVoiceClientId = 0;
  private registeredVoiceClientOwner: ManagedVoiceClientOwnerToken | null = null;
  private registeredVoiceClientScope: ManagedVoiceClientScope | null = null;
  private registeredVoiceClientUid: string | null = null;
  private spotifyController: SpotifyController;
  private queue: PlayQueue;
  private neteaseProvider: MusicProvider;
  private qqProvider: MusicProvider;
  private bilibiliProvider: MusicProvider;
  private youtubeProvider: MusicProvider;
  private localProvider: MusicProvider;
  private kugouProvider: MusicProvider;
  private spotifyProvider: MusicProvider;
  private jellyfinProvider: MusicProvider;
  private appleMusicService?: AppleMusicPlaylistService;
  private spotifyLinkParser: SpotifyLinkParser;
  private subsonicProvider?: SubsonicProvider;
  private subsonicSession?: symbol;
  private database: BotDatabase;
  private config: BotConfig;
  private logger: Logger;
  private avatarStore: AvatarStore;
  private connected = false;
  /** Fences async work and timers from earlier TeamSpeak connections. */
  private lifecycleGeneration = 0;
  private occupancyRequest = 0;
  private disconnectEmitted = false;
  private voteSkipUsers = new Set<string>();
  private isAdvancing = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private channelUserCount = 0;
  private autoPaused = false;
  /** True while the audible track is served by the Spotify sidecar (external
   *  PCM mode) — drives fence/handoff decisions in resolveAndPlay + cmdStop. */
  private currentSourceIsSpotify = false;
  private profileManager: BotProfileManager;
  private isFmMode = false;
  private fmProvider: MusicProvider | null = null;
  private fmRequesterName: string | undefined;
  private fmCookieOverride: string | undefined;
  /** Results of the most recent !search, for "#N" selection (issue #90). */
  private lastSearchResults: Song[] = [];
  /** Fences async resolveAndPlay requests against newer starts, stops, or clears. */
  private playbackRequest?: symbol;
  /** 当前曲实际播放时长（试听片段秒数或完整 duration）；resolveAndPlay 赋值。 */
  private effectiveDuration: number | undefined;
  /** Format metadata belongs to the selected queue entry and its current URL. */
  private currentStream?: ResolvedPlayback;
  /** Resume attempts for the current song's stream (#161); see resumeInterruptedStream. */
  private streamRecovery: {
    song: QueuedSong;
    attempts: number;
    position: number;
    session: number;
    generation: number;
    pauseRequested: boolean;
    inFlight: boolean;
    failedHosts: Set<string>;
  } | null = null;
  private playGate: Promise<unknown> = Promise.resolve();
  /** Per-bot Jellyfin playback-report session (start / ~10s progress / stop).
   *  null when the wired provider has no reporting capability. */
  private jellyfinReporter: JellyfinPlaybackReporter | null = null;
  /** Debounce handle for the live-queue snapshot writer (Feature 2, #119). */
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  /** Currently playing track info for platform playback reporting (NetEase/B站). */
  private currentPlayingTrack: { song: QueuedSong; reported: boolean } | null = null;

  constructor(options: BotInstanceOptions) {
    super();
    this.id = options.id;
    this.name = options.name;
    this.neteaseProvider = options.neteaseProvider;
    this.qqProvider = options.qqProvider;
    this.bilibiliProvider = options.bilibiliProvider;
    this.youtubeProvider = options.youtubeProvider;
    this.localProvider = options.localProvider ?? options.neteaseProvider;
    this.kugouProvider = options.kugouProvider ?? options.neteaseProvider;
    this.spotifyProvider = options.spotifyProvider ?? options.neteaseProvider;
    this.jellyfinProvider = options.jellyfinProvider ?? options.neteaseProvider;
    this.appleMusicService = options.appleMusicService;
    this.subsonicProvider = options.subsonicProvider;
    this.database = options.database;
    this.config = options.config;
    this.logger = options.logger.child({ botId: this.id });
    this.avatarStore = options.avatarStore;
    const spotifyWebApi =
      typeof (options.spotifyProvider as SpotifyProvider | undefined)?.getWebApi === "function"
        ? (options.spotifyProvider as SpotifyProvider).getWebApi()
        : undefined;
    this.spotifyLinkParser =
      options.spotifyLinkParser ??
      new SpotifyLinkParser({
        webApi: spotifyWebApi,
        getConfig: () => this.config.spotify,
        logger: this.logger.child({ component: "spotify-link-parser" }),
      });

    this.tsClient = new TS3Client(options.tsOptions, this.logger);
    this.openProtocol = new OpenProtocolManager({
      transport: this.tsClient,
      getConfig: () => ({
        locale: this.config.locale,
        commandPrefix: this.config.commandPrefix,
      }),
      logger: this.logger,
    });
    this.player = new AudioPlayer(this.logger);
    this.voiceDucking = new VoiceDuckingController(
      this.player,
      this.config.voiceDucking ?? { enabled: false, volumePercent: 30 },
    );
    this.managedVoiceClients =
      options.managedVoiceClients ?? new ManagedVoiceClientRegistry();
    this.configuredVoiceServerScope = {
      host: options.tsOptions.host,
      voicePort: options.tsOptions.port,
    };
    this.voiceServerScope = { ...this.configuredVoiceServerScope };
    this.queue = new PlayQueue();

    // Restore persisted per-bot player settings (#125): volume + play mode
    // survive restarts. getPlayerSettings returns validated values (the in-memory
    // defaults when the row/column is absent), so this is a harmless no-op for a
    // brand-new bot and reproduces the saved state for an existing one.
    try {
      const settings = this.database.getPlayerSettings(this.id);
      this.player.setVolume(settings.volume);
      const restoredMode = PLAY_MODE_BY_VALUE[settings.playMode];
      if (restoredMode) this.queue.setMode(restoredMode);
    } catch (err) {
      this.logger.warn({ err }, "Failed to restore player settings — using defaults");
    }

    // Structural typing (like localProvider.sweepUnreferenced): only the real
    // JellyfinProvider exposes createPlaybackReporter, so the netease fallback
    // provider simply leaves reporting off.
    const jfReportable = this.jellyfinProvider as MusicProvider & {
      createPlaybackReporter?: () => JellyfinPlaybackReporter;
    };
    this.jellyfinReporter = jfReportable.createPlaybackReporter?.() ?? null;

    // One long-lived Spotify sidecar controller per bot. Construction is
    // cheap and side-effect-free — nothing spawns until ensureStarted().
    const spotifyBase =
      options.spotifyDataDir ?? path.join(process.cwd(), "data", "spotify");
    const spotifyWorkDir = path.join(spotifyBase, this.id, "work");
    const spotifyConfigDir = path.join(spotifyBase, this.id, "config");
    // Stable per-bot ports for the go-librespot control API / OAuth callback.
    // These only reduce (not eliminate) cross-bot collisions: two bot ids that
    // hash to the same % 1000 bucket share ports and the second sidecar fails to
    // bind — see spotifyPortsForBotId() for the recommended per-bot free-port fix.
    const { apiPort: spotifyApiPort, callbackPort: spotifyCallbackPort } =
      spotifyPortsForBotId(this.id);
    const buildController =
      options.spotifyControllerFactory ??
      ((o) => new SpotifyController({ ...o }));
    this.spotifyController = buildController({
      config: this.config.spotify,
      workDir: spotifyWorkDir,
      configDir: spotifyConfigDir,
      logger: this.logger,
      // Per-bot id → unique Spotify Connect device name ("<base>-<id>"), so two
      // bots under the one shared account never register the same name and
      // misroute Connect commands (corner-case R2-5).
      instanceId: this.id,
      apiPort: spotifyApiPort,
      callbackPort: spotifyCallbackPort,
      oauth: options.spotifyOAuth,
    });

    const profileConfig = this.database.getProfileConfig(this.id);
    this.profileManager = new BotProfileManager(
      this.tsClient,
      this.logger,
      profileConfig,
      options.tsOptions.nickname,
      (coverUrl) => isProviderEnabled(this.config, "subsonic")
        ? this.subsonicProvider?.getProfileCover(coverUrl) : undefined,
    );

    // Best-effort: a corrupted/locked avatar file must not block bot startup.
    try {
      const relPath = this.database.getCustomAvatarPath(this.id);
      if (relPath) {
        const buf = this.avatarStore.read(relPath);
        // loadCustomAvatar, NOT setCustomAvatar (#148): we are still in the
        // constructor, so tsClient has not connected. setCustomAvatar would
        // start a file transfer right here and fail. profileManager.onConnect()
        // uploads it for real once the handshake completes.
        // `length > 0` because avatarStore.write is delete-then-write, so a
        // crash mid-write leaves a 0-byte file that is truthy as a Buffer.
        if (buf && buf.length > 0) this.profileManager.loadCustomAvatar(buf);
      }
    } catch (err) {
      this.logger.warn({ err }, "Failed to load custom avatar — skipping");
    }

    this.setupPlayerEvents();
    this.setupTsEvents();

    // Feature 2 (#119): persist a debounced snapshot of the live queue whenever
    // it changes, so it can be restored + resumed after a restart. Inert unless
    // config.savedQueuesEnabled is on (checked inside the scheduler).
    this.on("stateChange", () => this.scheduleQueueSnapshot());
  }

  private setupPlayerEvents(): void {
    this.player.on("frame", (opusFrame: Buffer, decodedMs?: number) => {
      const result = this.tsClient.sendVoiceData(opusFrame);
      const playback = this.currentStream;
      if (decodedMs && result === "accepted" && playback?.scrobble && this.connected &&
          this.queue.current() === playback.song && this.player.getState() === "playing") {
        const scrobble = playback.scrobble;
        scrobble.listenedMs += decodedMs;
        scrobble.nowPlaying ??= scrobble.report(false).catch(() => {
          this.logger.debug({ songId: playback.song.id }, "Subsonic now playing report failed");
        });
        if (scrobble.listenedMs >= scrobble.thresholdMs) this.submitSubsonicPlay(playback);
      }
      // A terminal fault can outlive a pause, queue change, or URL recovery.
      // Retry the actual send first so a repaired transport can clear it.
      if (result === "failed" && this.connected && this.player.getState() === "playing") {
        this.logger.warn("Voice transport is still failing; playback paused");
        this.cmdPause();
      }
    });

    this.player.on("trackEnd", (reason?: "clean-eof") => {
      const endedSong = this.queue.current();
      const endedSession = this.player.getPlaybackSessionId();
      this.finishCurrentPlayingTrack?.(true);

      const playback = this.currentStream;
      if (reason === "clean-eof" && this.connected && playback?.scrobble && playback.song === endedSong &&
          this.player.getState() === "idle") {
        const durationMs = (this.effectiveDuration ?? playback.song.duration) * 1000;
        // Short tracks may finish before the 30-second threshold. Allow a
        // small rounding tolerance while still requiring almost all the audio.
        const toleranceMs = Math.min(1_000, durationMs / 10);
        if (durationMs > 0 && durationMs <= SUBSONIC_SCROBBLE_MIN_MS &&
            playback.scrobble.listenedMs >= durationMs - toleranceMs) this.submitSubsonicPlay(playback);
      }
      this.resumeInterruptedStream()
        .catch(() => {
          this.logger.warn({ sessionId: endedSession, reason: "recovery-error" }, "Stream resume failed");
          return false;
        })
        .then((resumed) => {
          if (resumed) return;
          // A pending command may replace, stop, or restart the same queue
          // song before this continuation. Only advance the session that ended.
          if (
            !this.connected ||
            this.queue.current() !== endedSong ||
            this.player.getPlaybackSessionId() !== endedSession ||
            this.player.getState() !== "idle" ||
            (this.streamRecovery?.song === endedSong && this.streamRecovery.session === endedSession &&
              (this.streamRecovery.pauseRequested || this.streamRecovery.inFlight))
          ) return;
          this.logger.debug("Track ended, advancing queue");
          return this.playNext();
        })
        .catch((err) => {
          this.logger.error({ err }, "playNext failed after trackEnd");
        });
    });

    this.player.on("error", (err: Error) => {
      this.logger.error({ err }, "Player error");
      this.playNext().catch((err2) => {
        this.logger.error({ err: err2 }, "playNext failed after player error");
      });
    });

    // Spotify advances exclusively via the sidecar's WebSocket "trackEnded"
    // (the continuous go-librespot→ffmpeg pipe never EOFs per track, so the
    // player's own underrun "trackEnd" is suppressed in external mode). Guard
    // on the current song being spotify so a stray event can't double-advance
    // a URL track; playNext()'s isAdvancing guard covers any residual race.
    this.spotifyController.on("trackEnded", (_e: SpotifyTrackEndedEvent) => {
      if (this.queue.current()?.platform !== "spotify") return;
      this.logger.debug("Spotify track ended, advancing queue");
      this.playNext().catch((err) => {
        this.logger.error({ err }, "playNext failed after spotify trackEnded");
      });
    });
  }

  isLocalAudioEnabled(): boolean {
    return this.config.localAudioEnabled !== false;
  }

  /**
   * Reference-aware cleanup of uploaded local audio files. Delegates to the
   * local provider, which deletes a file only when it has been played AND is
   * no longer referenced by ANY bot's queue — so loop replays, prev, the song
   * being re-started, and the same upload queued on another bot are all safe.
   * Call this AFTER the queue mutation, so released songs are unreferenced
   * (and deleted) while songs that remain queued are preserved.
   */
  cleanupQueuedLocalSongs(reason: string): void {
    this.sweepLocalAudio(reason);
  }

  private sweepLocalAudio(reason: string): void {
    const provider = this.localProvider as MusicProvider & {
      sweepUnreferenced?: () => string[];
    };
    if (typeof provider.sweepUnreferenced !== "function") return;
    try {
      const deleted = provider.sweepUnreferenced();
      if (deleted.length) {
        this.logger.info({ count: deleted.length, reason }, "Cleaned up local audio files");
      }
    } catch (err) {
      this.logger.warn({ err, reason }, "Local audio cleanup failed");
    }
  }

  private isSameSong(a: QueuedSong | Song | null | undefined, b: QueuedSong | Song | null | undefined): boolean {
    return !!a && !!b && a.platform === b.platform && a.id === b.id;
  }

  private setupTsEvents(): void {
    this.tsClient.on("voiceSendFailed", (failure: TS3VoiceSendFailure) => {
      if (!this.connected) return;
      const recovery = this.streamRecovery;
      const pendingRecovery = this.player.getState() === "idle" && recovery &&
        recovery.song === this.queue.current() && recovery.generation === this.lifecycleGeneration &&
        recovery.session === this.player.getPlaybackSessionId();
      if (this.player.getState() !== "playing" && !pendingRecovery) return;
      this.logger.warn(
        { code: failure.code, consecutiveFailures: failure.consecutiveFailures, durationMs: failure.durationMs },
        "Voice transmission failed; playback paused. Restore the connection before resuming",
      );
      // Preserve the queue and seek position. Use the normal pause path so
      // Spotify also pauses and occupancy cannot resume a broken transport.
      this.cmdPause();
    });

    this.tsClient.on("textMessage", (msg: TS3TextMessage) => {
      this.handleTextMessage(msg).catch((err) => {
        this.logger.error({ err }, "Unhandled error in text message handler");
      });
    });

    this.tsClient.on("pluginCommand", (cmd: TS3PluginCommand) => {
      this.openProtocol?.handlePluginCommand(cmd).catch((err) => {
        this.logger.debug({ err }, "OpenProtocol plugin command handler failed");
      });
    });

    this.tsClient.on("disconnected", () => {
      // Always reset local state — covers the case where connect() never
      // completed (hanging handshake → 60s library idle timeout) and
      // this.connected was never flipped to true. Previously this handler
      // short-circuited on !this.connected, leaving player stuck as "playing".
      this.lifecycleGeneration++;
      this.connected = false;
      this.openProtocol?.reset();
      this._cancelIdleTimer();
      this.unregisterManagedVoiceClient(MANAGED_VOICE_CLIENT_RELEASE_GRACE_MS);
      this.voiceDucking.reset(true);
      // Cancel any pending live-queue snapshot BEFORE clearing the queue: a
      // debounced snapshot firing after clear() would persist an empty queue
      // (clearQueueState), wiping the state we want to restore on reconnect —
      // and since a manual stop→start reuses the same botId, that would clobber
      // the new instance's restored row (#119).
      if (this.snapshotTimer) {
        clearTimeout(this.snapshotTimer);
        this.snapshotTimer = null;
      }
      this.spotifyController.stop();
      this.currentSourceIsSpotify = false;
      this.player.stop();
      this.jellyfinReporter?.onStop();
      this.queue.clear();
      this.sweepLocalAudio("disconnected");
      // A lifecycle change must not leave a stale auto-resume armed.
      this.autoPaused = false;
      // Only emit externally once per lifecycle so clients don't see a
      // duplicate "disconnected" after an explicit disconnect() call.
      if (this.disconnectEmitted) return;
      this.disconnectEmitted = true;
      this.emit("disconnected");
    });

    this.tsClient.on("connected", () => {
      this.lifecycleGeneration++;
      this._cancelIdleTimer();
      // Fresh connection — clear any stale auto-pause flag from a prior session.
      this.autoPaused = false;
      this._startIdlePoller();
      this._startJellyfinReportPoller();
      this.openProtocol?.scheduleAnnounce();
    });

    this.tsClient.on("voiceActivity", (activity: TS3VoiceActivity) => {
      if (!this.connected) return;
      if (
        this.managedVoiceClients.hasClientUid(activity.clientUid) ||
        this.managedVoiceClients.has(this.voiceServerScope, activity.clientId)
      ) {
        return;
      }
      this.voiceDucking.handleVoiceActivity(activity.clientId);
    });

    // React near-instantly to channel membership changes. The 30s idle
    // poller remains the fallback if any of these events are missed.
    //
    // Enter and move events can confirm a listener's arrival even if the
    // occupancy query fails. Only arrivals in this channel can resume playback.
    this.tsClient.on("clientEnter", (event: { id: number; channelID: bigint }) => {
      this._resumeIfReturning(event.id, event.channelID);
      void this.refreshOccupancy();
    });
    this.tsClient.on("clientLeave", (event: { id: number }) => {
      this.voiceDucking.removeSpeaker(event.id);
      void this.refreshOccupancy();
    });
    this.tsClient.on("clientMoved", (event: { id: number; targetChannelID: bigint }) => {
      if (event.id === this.tsClient.getClientId()) {
        // Moving the bot invalidates every activity deadline from its old
        // channel even if no individual leave events arrive.
        this.voiceDucking.reset(false);
        // Carry the now-playing channel description over to the new
        // channel instead of leaving it stale in the old one (#159).
        this.profileManager.onChannelMoved(event.targetChannelID).catch((err) => {
          this.logger.warn({ err }, "Channel description move update failed");
        });
        this.openProtocol?.scheduleAnnounce();
      } else {
        this.voiceDucking.removeSpeaker(event.id);
        this._resumeIfReturning(event.id, event.targetChannelID);
      }
      void this.refreshOccupancy();
    });
  }

  private registerManagedVoiceClient(): void {
    this.unregisterManagedVoiceClient();
    const clientId = this.tsClient.getClientId();
    if (!Number.isSafeInteger(clientId) || clientId <= 0) return;

    const owner = {};
    const scope = { ...this.voiceServerScope };
    const clientUid = this.tsClient.getClientUid();
    if (this.managedVoiceClients.register(scope, clientId, owner, clientUid)) {
      this.registeredVoiceClientId = clientId;
      this.registeredVoiceClientOwner = owner;
      this.registeredVoiceClientScope = scope;
      this.registeredVoiceClientUid = clientUid;
    }
  }

  private unregisterManagedVoiceClient(graceMs = 0): void {
    const clientId = this.registeredVoiceClientId;
    const owner = this.registeredVoiceClientOwner;
    const clientUid = this.registeredVoiceClientUid ?? undefined;
    const scope = this.registeredVoiceClientScope
      ? { ...this.registeredVoiceClientScope }
      : { ...this.voiceServerScope };
    this.registeredVoiceClientId = 0;
    this.registeredVoiceClientOwner = null;
    this.registeredVoiceClientScope = null;
    this.registeredVoiceClientUid = null;
    if (clientId <= 0 || owner === null) return;

    const unregister = () => {
      this.managedVoiceClients.unregister(scope, clientId, owner, clientUid);
    };
    if (graceMs > 0) {
      const timer = setTimeout(unregister, graceMs);
      timer.unref?.();
    } else {
      unregister();
    }
  }

  /** Resume an automatic pause after a listener arrives in the bot's channel. */
  private _resumeIfReturning(listenerId: number, channelId: bigint): void {
    if (!this.connected || listenerId <= 0 || listenerId === this.tsClient.getClientId() ||
        channelId === 0n || channelId !== this.tsClient.getChannelId()) return;
    if (shouldResumeOnReturn(this.autoPaused, this.player.getState())) {
      this.handleOccupancy(1);
    }
  }

  private async refreshOccupancy(): Promise<void> {
    if (!this.connected) return;
    const request = ++this.occupancyRequest;
    const generation = this.lifecycleGeneration;
    const client = this.tsClient;
    try {
      const clients = await client.getClientsInChannel();
      if (!this.connected || this.lifecycleGeneration !== generation ||
          this.occupancyRequest !== request || this.tsClient !== client) return;
      // A 0-length result means the clientlist query failed (the bot is always
      // in its own channel) — occupancy is unknown, so don't act. Acting on it
      // would mis-read it as "empty" and falsely auto-pause / idle-disconnect.
      const userCount = occupancyFromClientList(clients.length);
      if (userCount !== null) this.handleOccupancy(userCount);
    } catch {
      // ignore — the 30s poll is the fallback
    }
  }

  async connect(): Promise<void> {
    this.lifecycleGeneration++;
    this._cancelIdleTimer();
    this.disconnectEmitted = false;
    await this.tsClient.connect();
    const resolvedEndpoint = this.tsClient.getResolvedVoiceEndpoint();
    this.voiceServerScope = {
      host:
        resolvedEndpoint?.host ?? this.configuredVoiceServerScope.host,
      voicePort:
        resolvedEndpoint?.port ?? this.configuredVoiceServerScope.voicePort,
    };
    // Race guard: if disconnect() was called while the handshake was
    // awaiting, don't flip connected back to true — that would leave the
    // bot in an inconsistent state (externally "connected" but the tsClient
    // has already been torn down).
    if (this.disconnectEmitted) {
      throw new Error("Connect aborted by concurrent disconnect");
    }
    this.connected = true;
    // Register only after the outer lifecycle race guard succeeds. The TS
    // wrapper emits its own "connected" event before connect() resolves, so
    // registering in that callback could let a cancelled, late handshake
    // overwrite a newer instance that reused the same client id.
    this.voiceDucking.reset(true);
    this.registerManagedVoiceClient();
    this.profileManager.onConnect();
    this.emit("connected");
    // Feature 2 (#119): restore + resume the live queue persisted before the
    // last shutdown. Best-effort and gated on savedQueuesEnabled; runs after
    // the bot is fully connected so resolveAndPlay can actually push audio.
    void this.restoreQueueFromSnapshot();
  }

  disconnect(): void {
    this.lifecycleGeneration++;
    this.playbackRequest = undefined;
    this._cancelIdleTimer();
    this.voiceDucking.reset(true);
    // Cancel any pending live-queue snapshot before clearing so it can't fire
    // afterwards and persist an empty queue over the state we keep for restore
    // (#119). The disconnected handler cancels too, but do it here as well for
    // the path where tsClient.disconnect() doesn't re-emit "disconnected".
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    this.spotifyController.stop();
    this.currentSourceIsSpotify = false;
    this.finishCurrentPlayingTrack?.(false);
    this.currentPlayingTrack = null;
    this.player.stop();
    this.jellyfinReporter?.onStop();
    this.queue.clear();
    this.sweepLocalAudio("disconnected");
    this.connected = false;
    if (!this.disconnectEmitted) {
      this.disconnectEmitted = true;
      this.emit("disconnected");
    }
    this.openProtocol?.reset();
    this.tsClient.disconnect();
    // Stop outbound PCM and initiate the TeamSpeak disconnect before removing
    // our id from the shared registry, minimizing the window in which another
    // managed bot could mistake our final packet for a human speaker.
    this.unregisterManagedVoiceClient(MANAGED_VOICE_CLIENT_RELEASE_GRACE_MS);
  }

  /** 外部更新 idleTimeoutMinutes（由 API 保存时调用） */
  updateIdleTimeout(minutes: number): void {
    this.config.idleTimeoutMinutes = minutes;
    if (minutes === 0) this._cancelIdleTimer();
  }

  /** 外部更新 autoPauseOnEmpty（由 API 保存时调用） */
  updateAutoPause(enabled: boolean): void {
    this.config.autoPauseOnEmpty = enabled;
    if (!enabled && this.autoPaused && this.player.getState() === "paused") {
      this.player.resume();
      if (this.queue.current()?.platform === "spotify") {
        this.spotifyController.resume().catch((err) =>
          this.logger.warn({ err }, "Spotify resume failed (auto-pause disabled)"));
      }
      this.autoPaused = false;
      this.emit("stateChange");
    }
  }

  /** Hot-apply voice ducking without mutating the user's base player volume. */
  updateVoiceDucking(settings: VoiceDuckingConfig): void {
    this.config.voiceDucking = { ...settings };
    this.voiceDucking.updateSettings(settings);
  }

  private _startIdlePoller(): void {
    const generation = this.lifecycleGeneration;
    // 每 30 秒检查一次频道人数
    const poll = async () => {
      if (!this.connected || this.lifecycleGeneration !== generation) return;
      await this.refreshOccupancy();
      if (this.connected && this.lifecycleGeneration === generation) setTimeout(poll, 30_000);
    };
    setTimeout(poll, 30_000);
  }

  private handleOccupancy(userCount: number): void {
    // idle-disconnect (unchanged behavior)
    if (userCount <= 0) this._scheduleIdleCheck();
    else this._cancelIdleTimer();
    // auto-pause
    const action = decideOccupancyAction(
      this.player.getState(),
      this.autoPaused,
      this.config.autoPauseOnEmpty,
      userCount,
    );
    if (action === "pause") {
      this.player.pause();
      // Occupancy paths drive player.pause()/resume() DIRECTLY (bypassing the
      // cmd handlers), so they must ALSO stop/resume the sidecar — else it
      // keeps decoding into an empty channel.
      if (this.queue.current()?.platform === "spotify") {
        this.spotifyController.pause().catch((err) =>
          this.logger.warn({ err }, "Spotify pause failed (occupancy)"));
      }
      this.autoPaused = true;
      this.emit("stateChange");
    } else if (action === "resume") {
      this.player.resume();
      if (this.queue.current()?.platform === "spotify") {
        this.spotifyController.resume().catch((err) =>
          this.logger.warn({ err }, "Spotify resume failed (occupancy)"));
      }
      this.autoPaused = false;
      this.emit("stateChange");
    }
  }

  /**
   * ~10s Jellyfin progress reporting, following the _startIdlePoller pattern:
   * a self-rescheduling timeout guarded by this.connected, so it needs no
   * explicit teardown. When the current track is not (or no longer) a jellyfin
   * item, onStop() idempotently closes any open report session.
   */
  private _startJellyfinReportPoller(): void {
    if (!this.jellyfinReporter) return;
    const tick = () => {
      if (!this.connected) return;
      const reporter = this.jellyfinReporter!;
      const current = this.queue.current();
      const state = this.player.getState();
      if (current?.platform === "jellyfin" && (state === "playing" || state === "paused")) {
        reporter.onTick(current.id, this.player.getElapsed(), state === "paused");
      } else {
        reporter.onStop();
      }
      setTimeout(tick, 10_000);
    };
    setTimeout(tick, 10_000);
  }

  private _scheduleIdleCheck(): void {
    if (this.idleTimer !== null) return; // 已经在倒计时，不重复创建
    const minutes = this.config.idleTimeoutMinutes ?? 0;
    if (!this.connected || minutes <= 0) return;
    const generation = this.lifecycleGeneration;
    this.idleTimer = setTimeout(() => {
      if (!this.connected || this.lifecycleGeneration !== generation) return;
      this.logger.info({ idleMinutes: minutes }, "Channel empty, disconnecting due to idle timeout");
      this.disconnect();
    }, minutes * 60 * 1000);
  }

  private _cancelIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private async handleTextMessage(msg: TS3TextMessage): Promise<void> {
    const parsed = parseCommand(
      msg.message,
      this.config.commandPrefix,
      this.config.commandAliases
    );
    if (!parsed) return;

    // A numeric invoker ID only belongs to this TeamSpeak connection.
    const generation = this.lifecycleGeneration;
    const isCurrent = () => this.lifecycleGeneration === generation;
    const allowed = await this.isCommandAllowed(parsed.name, msg);
    if (!isCurrent()) return;

    if (!allowed) {
      this.logger.info(
        { command: parsed.name, invoker: msg.invokerName },
        "Command denied: invoker not in adminGroups"
      );
      try {
        await sendTextReply(this.tsClient, msg, COMMAND_DENIED_MESSAGE);
      } catch (sendErr) {
        this.logger.error({ err: sendErr }, "Failed to send permission-denied message to chat");
      }
      return;
    }

    this.logger.info(
      { command: parsed.name, args: parsed.args, invoker: msg.invokerName },
      "Command received"
    );

    try {
      const response = await this.executeCommand(parsed, msg);
      if (response) {
        // A single long reply (e.g. full lyrics) would exceed TeamSpeak's
        // per-message byte cap, so split it and send the chunks in order.
        for (const chunk of splitTextIntoChunks(response)) {
          if (!isCurrent()) return;
          await sendTextReply(this.tsClient, msg, chunk);
        }
      }
    } catch (err) {
      if (!isCurrent()) return;
      this.logger.error({ err, command: parsed.name }, "Command execution error");
      try {
        await sendTextReply(this.tsClient, msg, `Error: ${(err as Error).message}`);
      } catch (sendErr) {
        this.logger.error({ err: sendErr }, "Failed to send error message to chat");
      }
    }
  }

  /**
   * Decide whether a chat command may run for this sender. Reads adminGroups
   * live from this.config. Public commands and the enforcement-off case are
   * allowed with NO query. For an ENFORCED admin command we resolve the
   * sender's CURRENT server groups with a targeted server-wide lookup rather
   * than trusting the text event's cached groups — those are empty for
   * out-of-channel senders and stale after a live promotion/demotion. Fails
   * closed when the groups can't be determined.
   */
  private async isCommandAllowed(commandName: string, msg: TS3TextMessage): Promise<boolean> {
    const adminGroups = this.config.adminGroups;
    // Public command, or enforcement off → allow without any lookup.
    // (canRunCommand with empty groups is true iff the command is public OR
    // adminGroups is empty.)
    if (canRunCommand(commandName, [], adminGroups)) return true;
    // Enforced admin command: authoritative decision uses freshly-resolved,
    // server-wide groups. Fail closed if they can't be determined.
    const groups = await this.lookupInvokerGroups(msg.invokerId);
    return canRunCommand(commandName, groups, adminGroups);
  }

  /**
   * Resolve the sender's current server groups by client id, server-wide.
   * Returns [] on a bad id or query failure (→ fail-closed deny upstream).
   */
  private async lookupInvokerGroups(invokerId: string): Promise<string[]> {
    const clid = Number(invokerId);
    if (!Number.isFinite(clid) || clid <= 0) return [];
    try {
      return await this.tsClient.getClientServerGroups(clid);
    } catch {
      return [];
    }
  }

  async executeCommand(
    cmd: ParsedCommand,
    msg?: TS3TextMessage,
    requesterName = this.requesterNameFromMessage(msg),
    requesterId?: string,
  ): Promise<string | null> {
    // Reject commands that would push audio when the bot isn't connected:
    // otherwise ffmpeg spawns and voice goes to a half-initialized or
    // torn-down TS client, leaving player.state="playing" on a disconnected
    // bot. Config-only commands (vol, mode, clear, stop, queue, now) are
    // still allowed so the UI stays usable while the bot is offline.
    const AUDIO_COMMANDS = new Set([
      "play",
      "add",
      "playnext",
      "pn",
      "next",
      "skip",
      "prev",
      "playlist",
      "album",
      "fm",
      "artist",
    ]);
    if (!this.connected && AUDIO_COMMANDS.has(cmd.name)) {
      throw new Error("Bot is not connected to TeamSpeak");
    }
    switch (cmd.name) {
      case "search":
      case "find":
        return this.cmdSearch(cmd);
      case "play":
        return this.cmdPlay(cmd, requesterName, requesterId);
      case "add":
        return this.cmdAdd(cmd, requesterName, requesterId);
      case "playnext":
      case "pn":
        return this.cmdPlayNext(cmd, requesterName, requesterId);
      case "pause":
        return this.cmdPause();
      case "resume":
        return this.cmdResume();
      case "stop":
        return this.cmdStop();
      case "next":
      case "skip":
        return (await this.skipToNext()).message;
      case "prev":
        return this.cmdPrev();
      case "vol":
        return this.cmdVol(cmd);
      case "now":
        return this.cmdNow();
      case "queue":
      case "list":
        return this.cmdQueue();
      case "clear":
        return this.cmdClear();
      case "remove":
        return this.cmdRemove(cmd);
      case "mode":
        return this.cmdMode(cmd);
      case "playlist":
        return this.cmdPlaylist(cmd, requesterName, requesterId);
      case "album":
        return this.cmdAlbum(cmd, requesterName, requesterId);
      case "fm":
        return this.cmdFm(cmd, requesterName, requesterId);
      case "artist":
        return this.cmdArtist(cmd, requesterName, requesterId);
      case "vote":
        return this.cmdVote(msg);
      case "lyrics":
        return this.cmdLyrics();
      case "move":
        return this.cmdMove(cmd);
      case "follow":
        return this.cmdFollow(msg);
      case "save":
        return this.cmdSaveQueue(cmd);
      case "load":
        return this.cmdLoadQueue(cmd);
      case "queues":
        return this.cmdListQueues();
      case "help":
        return this.cmdHelp();
      default:
        return `Unknown command: ${cmd.name}. Type ${this.config.commandPrefix}help for help.`;
    }
  }

  getProviderFor(platform: Platform): MusicProvider {
    if (platform === "bilibili") return this.bilibiliProvider;
    if (platform === "youtube") return this.youtubeProvider;
    if (platform === "local") return this.localProvider;
    if (platform === "kugou") return this.kugouProvider;
    if (platform === "spotify") return this.spotifyProvider;
    if (platform === "jellyfin") return this.jellyfinProvider;
    if (platform === "subsonic") {
      this.assertProviderEnabled(platform);
      if (!this.subsonicProvider) throw new Error("Subsonic 音源未配置");
      return this.subsonicProvider;
    }
    return platform === "qq" ? this.qqProvider : this.neteaseProvider;
  }

  /** Revoke old stream URLs on disable or server/account change, including
   *  a pending URL lookup. Leave the queue and unrelated playback intact. */
  invalidateSubsonicPlayback(): void {
    this.subsonicSession = Symbol();
    if (this.lastSearchResults?.some(song => song.platform === "subsonic")) this.lastSearchResults = [];
    if (this.streamRecovery?.song.platform === "subsonic") this.streamRecovery = null;
    if (this.currentStream?.song.platform !== "subsonic") return;
    this.currentStream = undefined;
    this.effectiveDuration = undefined;
    this.player.stop();
    this.autoPaused = false;
    void this.profileManager.onSongChange(null).catch(() => this.logger.warn("Profile restore failed"));
    this.emit("stateChange");
  }

  /** Friendly gate for user-selected platforms (flags / URLs / REST params). */
  assertProviderEnabled(platform: Platform): void {
    if (!isProviderEnabled(this.config, platform)) {
      throw new Error(
        `音源未启用：${platform}（provider disabled — 需在配置 enabledProviders 中开启）`,
      );
    }
  }

  private disableFmMode(): void {
    this.isFmMode = false;
    this.fmProvider = null;
    this.fmRequesterName = undefined;
    this.fmCookieOverride = undefined;
  }

  /** Chat-command source flags. No flag → the configured default platform
   *  (netease in the default config; otherwise the first enabled source by
   *  fixed priority — see defaultPlatform()). */
  private static readonly FLAG_PLATFORMS: ReadonlyArray<[string, Platform]> = [
    ["b", "bilibili"],
    ["q", "qq"],
    ["y", "youtube"],
    ["k", "kugou"],
    ["s", "spotify"],
    ["n", "netease"],
    ["j", "jellyfin"],
    ["u", "subsonic"],
  ];

  private getProvider(flags: Set<string>): MusicProvider {
    for (const [flag, platform] of BotInstance.FLAG_PLATFORMS) {
      if (flags.has(flag)) {
        this.assertProviderEnabled(platform);
        return this.getProviderFor(platform);
      }
    }
    const def = defaultPlatform(this.config);
    this.assertProviderEnabled(def);
    return this.getProviderFor(def);
  }

  private requesterNameFromMessage(msg?: TS3TextMessage): string | undefined {
    const name = msg?.invokerName?.trim();
    return name || undefined;
  }

  private withRequester<T extends Song | QueuedSong>(
    song: T,
    requesterName?: string,
    requesterId?: string,
  ): T & { requestedBy?: string; requestedById?: string } {
    const requestedBy = requesterName?.trim();
    const requestedById = requesterId?.trim();
    return {
      ...song,
      ...(requestedBy ? { requestedBy } : {}),
      ...(requestedById ? { requestedById } : {}),
    };
  }

  /** Resolve the URL and start playback if this request still owns the queue. */
  async resolveAndPlay(
    song: QueuedSong,
    onFailure?: (failure: PlayFailure) => void,
    commitQueue?: () => void,
  ): Promise<boolean> {
    const request = Symbol();
    this.playbackRequest = request;
    const generation = this.lifecycleGeneration;
    const subsonicSession = song.platform === "subsonic" ? this.subsonicSession : undefined;
    const isSubsonicInvalidated = () =>
      song.platform === "subsonic" &&
      (!isProviderEnabled(this.config, "subsonic") || this.subsonicSession !== subsonicSession);
    const isCancelled = () =>
      !this.connected ||
      this.lifecycleGeneration !== generation ||
      this.playbackRequest !== request ||
      isSubsonicInvalidated() ||
      (!commitQueue && typeof this.queue?.current === "function" && this.queue.current() !== song);
    const fail = (message: string, code: PlayFailure["code"] = "unknown") => {
      onFailure?.({ platform: song.platform, songId: song.id, code, message });
    };
    if (isSubsonicInvalidated()) {
      fail("Subsonic 音源已停用或已重新配置");
      return false;
    }
    if (!this.connected) {
      this.logger.warn({ songId: song.id, name: song.name }, "resolveAndPlay called on disconnected bot — skipping");
      fail("机器人未连接到 TeamSpeak");
      return false;
    }
    if (song.platform === "local" && !this.isLocalAudioEnabled()) {
      this.logger.warn({ songId: song.id, name: song.name }, "Local audio playback disabled — refusing track");
      fail("该机器人已关闭本地音频播放");
      return false;
    }
    let isSpotify = false;
    try {
      const provider = this.getProviderFor(song.platform);
      if (song.platform === "bilibili" && (!song.id.includes("?p=") || song.duration === 0)) {
        const detail = await provider.getSongDetail(song.id);
        if (isCancelled()) return false;
        if (detail) {
          song.duration = detail.duration;
          song.name = detail.name;
          song.id = detail.id;
        }
      }
      let reportSubsonicPlay: ((submission: boolean) => Promise<void>) | undefined;
      if (song.platform === "subsonic") {
        reportSubsonicPlay = this.subsonicProvider?.createScrobble(song.id);
      }
      let selectedQuality: string | undefined;
      let result: SongUrlResult | null = null;
      const fallbacks = provider.getFallbackQualities?.() ?? [];
      const qualities: (string | undefined)[] = [undefined, ...fallbacks];
      let lastError: unknown;
      for (const quality of qualities) {
        try {
          const candidate = quality === undefined
            ? await provider.getSongUrl(song.id)
            : await provider.getSongUrl(song.id, quality);
          if (isCancelled()) return false;
          if (candidate?.url) {
            selectedQuality = quality;
            result = candidate;
            break;
          }
        } catch (err) {
          if (isCancelled()) return false;
          lastError = err;
          if (err instanceof SongUrlUnavailable && (
            err.failure.code === "upstream_request_failed" ||
            err.failure.code === "provider_verification_required" ||
            err.failure.code === "no_copyright"
          )) {
            throw err;
          }
        }
      }
      if (!result && lastError) throw lastError;
      if (!result?.url) {
        this.logger.warn({ songId: song.id, name: song.name }, "No URL available, skipping");
        fail("未返回可用播放地址");
        return false;
      }
      if (isCancelled()) {
        if (!this.connected) {
          this.logger.warn(
            { songId: song.id, name: song.name },
            "bot disconnected during URL resolve — aborting playback",
          );
        }
        return false;
      }
      // Stage 2: a `spotify:` sentinel URI means the go-librespot sidecar
      // serves the audio, NOT ffmpeg. Start the per-bot sidecar on demand; if
      // it can't run (disabled / non-Linux / binary missing) keep the Stage-1
      // fallback message + skip so the queue keeps moving.
      if (isSpotifyUri(result.url)) {
        isSpotify = true;
        const ready = await this.spotifyController.ensureStarted();
        if (isCancelled()) return false;
        if (!ready) {
          this.logger.info({ songId: song.id, name: song.name }, "Spotify backend unavailable — skipping");
          await this.tsClient.sendTextMessage(SPOTIFY_UNAVAILABLE_MESSAGE);
          fail("Spotify 播放服务不可用");
          return false;
        }
        const played = await this.spotifyController.playTrack(result.url);
        if (isCancelled()) return false;
        if (!played) {
          this.logger.info({ songId: song.id, name: song.name }, "Spotify playTrack failed — skipping");
          await this.tsClient.sendTextMessage(SPOTIFY_UNAVAILABLE_MESSAGE);
          fail("Spotify 启动播放失败");
          return false;
        }
        if (commitQueue) this.player.resetFailures?.();
        if (commitQueue || !this.player.isExternalActive()) {
          this.player.playPcmStream(this.spotifyController.getPcmStream(), {
            onExternalEnd: () => {
              this.logger.warn("Spotify PCM stream ended unexpectedly — recovering");
              this.spotifyController.stop();
              this.player.stop();
              this.currentSourceIsSpotify = false;
            },
          });
        } else {
          this.player.resume();
        }
        this.finishCurrentPlayingTrack?.(false);
        this.currentPlayingTrack = { song, reported: false };
        this.currentSourceIsSpotify = true;
        song.url = result.url;
        // Spotify has no preview clip or URL stall watchdog.
        this.effectiveDuration = song.duration;
        this.currentStream = { song, url: result.url, isTrial: false };
      } else {
        let gainDb = 0;
        if (this.config.audioNormalization?.enabled) {
          gainDb = await this.resolveSongGain(song, result.url);
          if (isCancelled()) return false;
        }
        // Pause the sidecar before URL playback reclaims the PCM buffer.
        if (this.currentSourceIsSpotify) {
          this.spotifyController.pause().catch((err) =>
            this.logger.warn({ err }, "Failed to pause Spotify sidecar on source switch"));
          this.currentSourceIsSpotify = false;
        }
        if (commitQueue) this.player.resetFailures?.();
        // OpenSubsonic stream URLs carry reusable authentication parameters.
        if (song.platform !== "subsonic") song.url = result.url;
        // 试听片段用试听时长（让 player nearEnd 正确触发自动切歌）；完整曲回退 song.duration
        this.effectiveDuration = result.trialDuration ?? song.duration;
        if (result.trialDuration) {
          if (!song.name.startsWith("（VIP试听）")) {
            song.name = `（VIP试听）${song.name}`;
          }
        } else if (song.name.startsWith("（VIP试听）")) {
          song.name = song.name.slice("（VIP试听）".length);
        }

        const duration = this.effectiveDuration ?? 0;
        this.currentStream = {
          song,
          url: result.url,
          quality: result.quality ?? selectedQuality,
          isTrial: result.trialDuration !== undefined,
          scrobble: reportSubsonicPlay && {
            report: reportSubsonicPlay,
            listenedMs: 0,
            thresholdMs: Math.min(
              SUBSONIC_SCROBBLE_MAX_MS,
              Math.max(SUBSONIC_SCROBBLE_MIN_MS, Number.isFinite(duration) ? duration * 500 : 0),
            ),
          },
        };

        this.finishCurrentPlayingTrack?.(false);
        this.currentPlayingTrack = { song, reported: false };
        this.playResolvedStream(result, 0, this.effectiveDuration, gainDb);
      }
    } catch (err) {
      if (isCancelled()) return false;
      this.logger.error({ err, songId: song.id }, "Failed to resolve URL");
      onFailure?.(toPlayFailure(song.platform, song.id, err));
      return false;
    }

    // A direct play request commits its queue only after playback starts.
    commitQueue?.();
    this.voteSkipUsers.clear();
    // Playback has started. Failures in bookkeeping must not skip a track
    // or turn an otherwise successful playback request into an error.
    this.autoPaused = false;
    try {
      if (!isSpotify && song.platform === "jellyfin") this.jellyfinReporter?.onTrackStart(song.id);
      else this.jellyfinReporter?.onStop();
    } catch (err) {
      this.logger.warn({ err, songId: song.id }, "Failed to report playback session");
    }
    try {
      this.database.addPlayHistory({
        botId: this.id,
        songId: song.id,
        songName: song.name,
        artist: song.artist,
        album: song.album,
        platform: song.platform,
        coverUrl: song.coverUrl,
        requestedBy: song.requestedBy,
      });
    } catch (err) {
      this.logger.warn({ err, songId: song.id }, "Failed to save play history");
    }
    if (!isSpotify && this.config.audioNormalization?.enabled) {
      this.preAnalyzeNextTrack();
    }
    this.emit("stateChange");
    // Profile uploads can outlive a short track. Let the queue advance while
    // the profile manager's generation checks discard superseded updates.
    void this.syncProfileToSong(song);
    return true;
  }

  /**
   * 获取或提前分析当前曲目的音量增益分贝。若已缓存则秒返，未分析则调用 FFmpeg loudnorm 分析并写入数据库。
   */
  private async resolveSongGain(song: QueuedSong, url: string): Promise<number> {
    try {
      const cached = this.database.getSongLoudness(song.platform, song.id);
      if (cached) {
        return cached.gainDb;
      }
      const targetLufs = this.config.audioNormalization?.targetLufs ?? -16;
      (async () => {
        try {
          const analysis = await analyzeAudioLoudness(url, {
            targetLufs,
            maxAnalyzeSeconds: BACKGROUND_ANALYZE_SECONDS,
            timeoutMs: 20000,
            logger: this.logger,
          });
          if (analysis) {
            this.database.saveSongLoudness(
              song.platform,
              song.id,
              analysis.integratedLoudness,
              analysis.truePeak,
              analysis.gainDb,
            );
            this.logger.debug(
              { songId: song.id, platform: song.platform, gainDb: analysis.gainDb },
              "Background loudness analysis completed for current track",
            );
          }
        } catch (err) {
          this.logger.debug({ err, songId: song.id }, "Background loudness analysis failed");
        }
      })().catch(() => {});
    } catch (err) {
      this.logger.warn({ err, songId: song.id }, "Failed to analyze song loudness — falling back to 0 dB");
    }
    return 0;
  }

  /**
   * 后台异步预分析队列中下一首曲目，提前入库，消除后续切歌延迟。
   */
  public preAnalyzeNextTrack(): void {
    if (!this.config.audioNormalization?.enabled) return;

    const nextSong = this.queue.peekNext();
    if (!nextSong || nextSong.platform === "spotify") return;

    const cached = this.database.getSongLoudness(nextSong.platform, nextSong.id);
    if (cached) return;

    (async () => {
      try {
        const provider = this.getProviderFor(nextSong.platform);
        const res = await provider.getSongUrl(nextSong.id);
        if (!res?.url || isSpotifyUri(res.url)) return;

        const targetLufs = this.config.audioNormalization?.targetLufs ?? -16;
        const analysis = await analyzeAudioLoudness(res.url, {
          targetLufs,
          maxAnalyzeSeconds: BACKGROUND_ANALYZE_SECONDS,
          timeoutMs: 20000,
          logger: this.logger,
        });
        if (analysis) {
          this.database.saveSongLoudness(
            nextSong.platform,
            nextSong.id,
            analysis.integratedLoudness,
            analysis.truePeak,
            analysis.gainDb,
          );
          this.logger.debug(
            { songId: nextSong.id, platform: nextSong.platform, gainDb: analysis.gainDb },
            "Background loudness pre-analysis completed for next track",
          );
        }
      } catch (err) {
        this.logger.debug({ err, songId: nextSong.id }, "Background loudness pre-analysis failed");
      }
    })().catch(() => {});
  }

  private playResolvedStream(result: SongUrlResult, position: number, duration: number, gainDb = 0): void {
    if (gainDb !== 0 && result.httpHeaders) this.player.play(result.url, position, duration, gainDb, result.httpHeaders);
    else if (gainDb !== 0) this.player.play(result.url, position, duration, gainDb);
    else if (result.httpHeaders) this.player.play(result.url, position, duration, result.httpHeaders);
    else this.player.play(result.url, position, duration);
  }

  private submitSubsonicPlay(playback: ResolvedPlayback): void {
    const scrobble = playback.scrobble;
    if (!scrobble?.nowPlaying) return;
    // URL renewal reuses this playback object, preserving both the listening
    // time and the submission decision across decoder sessions.
    playback.scrobble = undefined;
    const session = this.subsonicSession;
    void scrobble.nowPlaying.then(() => {
      if (session === this.subsonicSession && isProviderEnabled(this.config, "subsonic")) return scrobble.report(true);
    }).catch(() => {
      this.logger.debug({ songId: playback.song.id }, "Subsonic playback submission failed");
    });
  }

  private static readonly RESUMABLE_PLATFORMS: ReadonlySet<Platform> = new Set(["bilibili", "netease", "qq", "kugou", "subsonic"]);
  /** A track that ends within this many seconds of its duration ended normally. */
  private static readonly STREAM_END_TOLERANCE_S = 30;
  private static readonly MAX_STREAM_RESUMES = 3;
  private static readonly MAX_STREAM_URL_LOOKUPS = 3;

  /**
   * Renew an interrupted finite CDN stream and seek to the audio clock at EOF.
   * The existing recovery budget bounds restarts that make no progress.
   *
   * Returns true when it handled the end (resumed, or a newer track has
   * already taken over), false when the caller should advance the queue.
   */
  private async resumeInterruptedStream(): Promise<boolean> {
    const song = this.queue.current();
    if (!song || !this.connected || !BotInstance.RESUMABLE_PLATFORMS.has(song.platform)) {
      return false;
    }
    const bilibili = song.platform === "bilibili";
    const subsonic = song.platform === "subsonic";
    if (subsonic && !isProviderEnabled(this.config, song.platform)) return false;
    const source = song.url ? URL.parse(song.url) : null;
    const playback = this.currentStream?.song === song &&
      (subsonic || this.currentStream.url === song.url)
      ? this.currentStream : undefined;
    const duration = this.effectiveDuration ?? song.duration;
    const elapsed = this.player.getElapsed();
    const position = bilibili ? Math.floor(elapsed) : elapsed;
    const endedSession = this.player.getPlaybackSessionId();
    if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position) || position < 0 ||
        duration - position <= BotInstance.STREAM_END_TOLERANCE_S) {
      return false;
    }
    // Music previews can start at a different offset than the full song.
    if (!bilibili && !subsonic && (playback?.isTrial || position <= 0 ||
        (source?.protocol !== "http:" && source?.protocol !== "https:"))) return false;
    if (this.player.getState() !== "idle") return true;
    const generation = this.lifecycleGeneration;

    const recovery = this.streamRecovery;
    if (
      !recovery ||
      recovery.song !== song ||
      recovery.session !== endedSession ||
      recovery.generation !== generation ||
      position - recovery.position > BotInstance.STREAM_END_TOLERANCE_S
    ) {
      this.streamRecovery = {
        song, attempts: 0, position, session: endedSession, generation,
        pauseRequested: false, inFlight: false, failedHosts: new Set(),
      };
    }
    const state = this.streamRecovery!;
    if (state.inFlight) return true;
    if (state.attempts >= BotInstance.MAX_STREAM_RESUMES) {
      this.logger.warn(
        { songId: song.id, position, duration, attempts: state.attempts },
        "Stream keeps ending early — giving up and advancing",
      );
      this.streamRecovery = null;
      return false;
    }
    state.position = position;
    const failedHost = source?.hostname.replace(/\.$/, "");
    if (bilibili && failedHost) state.failedHosts.add(failedHost);

    this.logger.warn(
      { platform: song.platform, songId: song.id, position, duration, attempt: state.attempts + 1 },
      "Stream ended before the track did — resuming with a fresh URL",
    );
    state.inFlight = true;
    const isCurrent = () => this.connected && this.lifecycleGeneration === generation &&
      this.streamRecovery === state && this.queue.current() === song &&
      this.player.getPlaybackSessionId() === endedSession && this.player.getState() === "idle";
    const cancelled = () => {
      if (this.streamRecovery === state) this.streamRecovery = null;
      return true;
    };
    try {
      for (let lookup = 0; lookup < BotInstance.MAX_STREAM_URL_LOOKUPS; lookup++) {
        if (!isCurrent()) return cancelled();
        if (lookup > 0) {
          await new Promise<void>(resolve => setTimeout(resolve, lookup * 1000));
          if (!isCurrent()) return cancelled();
        }
        let result: Awaited<ReturnType<MusicProvider["getSongUrl"]>> = null;
        let reason = "no-url";
        try {
          result = await this.getProviderFor(song.platform).getSongUrl(
            song.id, playback?.quality, bilibili ? { avoidHosts: state.failedHosts } : { refresh: true },
          );
        } catch (err) {
          if (!isCurrent()) return cancelled();
          if (err instanceof SongUrlUnavailable && (
            err.failure.code === "upstream_request_failed" ||
            err.failure.code === "provider_verification_required" ||
            err.failure.code === "no_copyright"
          )) {
            return false;
          }
          reason = "lookup-error";
        }
        // Skip, stop, reconnect, or a new playback session supersedes the lookup.
        if (!isCurrent()) return cancelled();
        if (result?.url) {
          if (!bilibili && !subsonic) {
            const stream = URL.parse(result.url);
            if (result.trialDuration !== undefined || (stream?.protocol !== "http:" && stream?.protocol !== "https:")) {
              this.logger.warn({ platform: song.platform, songId: song.id }, "Fresh URL cannot resume the full track");
              return false;
            }
          }
          // Lookup retries do not consume the actual decoder resume budget.
          state.attempts++;
          if (!subsonic) song.url = result.url;
          if (playback) playback.url = result.url;
          const gainDb = this.config?.audioNormalization?.enabled
            ? (this.database?.getSongLoudness?.(song.platform, song.id)?.gainDb ?? 0)
            : 0;
          this.playResolvedStream(result, position, duration, gainDb);
          state.session = this.player.getPlaybackSessionId();
          if (state.pauseRequested) this.player.pause();
          this.emit("stateChange");
          return true;
        }
        this.logger.warn(
          { platform: song.platform, sessionId: endedSession, position, duration, lookupAttempt: lookup + 1, reason },
          "Fresh stream URL lookup failed",
        );
      }
      return false;
    } finally {
      state.inFlight = false;
    }
  }


  private async syncProfileToSong(song: QueuedSong | null): Promise<void> {
    try {
      await this.profileManager.onSongChange(song);
    } catch (err) {
      this.logger.warn({ err }, "Profile update failed after song change");
    }
  }

  /**
   * Resolve a !play/!add/!playnext argument into a single Song, supporting three
   * forms (issue #90):
   *   1) "#N"           — the Nth result of the previous !search
   *   2) id <id> / URL  — an exact song (disambiguates same-name songs)
   *   3) plain text     — search, returning the single most-popular hit (legacy)
   */
  private async resolvePlayQuery(cmd: ParsedCommand): Promise<{ song?: Song; error?: string }> {
    const args = (cmd.args ?? "").trim();
    const p = this.config.commandPrefix;

    // 1) "#N" — pick from the previous !search.
    const sel = parseSelectionIndex(args);
    if (sel !== null) {
      if (this.lastSearchResults.length === 0)
        return { error: `No recent search. Use ${p}search <name> first.` };
      if (sel > this.lastSearchResults.length)
        return { error: `Invalid selection #${sel}. ${p}search returned ${this.lastSearchResults.length} results.` };
      let song = this.lastSearchResults[sel - 1];
      if (song.platform === "subsonic") this.assertProviderEnabled(song.platform);
      if (song.platform === "bilibili") {
        const detail = await this.getProviderFor("bilibili").getSongDetail(song.id);
        if (detail) song = { ...detail, platform: "bilibili" };
      }
      return { song };
    }

    // 2) id/URL — fetch that exact song (also follow share short links like b23.tv).
    let ref = parseSongRef(args);
    if (!ref) {
      const shortLink = findShareShortLink(args);
      if (shortLink) {
        const target = await resolveShareLink(shortLink);
        if (target) {
          ref = parseSongRef(target);
        }
      }
    }
    if (ref) {
      if (ref.platform) this.assertProviderEnabled(ref.platform);
      const provider = ref.platform ? this.getProviderFor(ref.platform) : this.getProvider(cmd.flags);
      const song = await provider.getSongDetail(ref.id);
      if (!song) return { error: `No song found for ${ref.platform ?? provider.platform} id: ${ref.id}` };
      return { song: { ...song, platform: provider.platform } };
    }

    // 3) Plain search term — single most-popular hit (historical behavior).
    const provider = this.getProvider(cmd.flags);
    const result = await provider.search(args, 1);
    if (result.songs.length === 0) return { error: `No results found for: ${args}` };
    let song = result.songs[0];
    if (provider.platform === "bilibili") {
      const detail = await provider.getSongDetail(song.id);
      if (detail) song = detail;
    }
    return { song: { ...song, platform: provider.platform } };
  }

  private async cmdSearch(cmd: ParsedCommand): Promise<string> {
    const p = this.config.commandPrefix;
    if (!cmd.args) return `Usage: ${p}search <name> [-q|-k|-b|-y]`;
    const provider = this.getProvider(cmd.flags);
    const result = await provider.search(cmd.args, 8);
    if (result.songs.length === 0) return `No results found for: ${cmd.args}`;
    this.lastSearchResults = result.songs.map((s) => ({ ...s, platform: provider.platform }));
    const lines = this.lastSearchResults.map(
      (s, i) => `${i + 1}. ${s.name} - ${s.artist}${s.album ? ` 《${s.album}》` : ""} [id:${s.id}]`,
    );
    return [
      `搜索结果（用 ${p}play #序号 播放，或 ${p}play id <id>）:`,
      ...lines,
    ].join("\n");
  }

  private async cmdPlay(cmd: ParsedCommand, requesterName?: string, requesterId?: string): Promise<string> {
    if (!cmd.args) return `Usage: ${this.config.commandPrefix}play <song name | #N | id <id> | URL>`;
    if (parseAppleMusicUrl(cmd.args)) {
      try {
        const res = await this.importAppleMusicPlaylist(
          cmd.args,
          "replace",
          requesterName,
          requesterId,
          { notifyChatOnFinish: true },
        );
        return res.message;
      } catch (err) {
        return (err as Error).message;
      }
    }
    if (isSpotifyInput(cmd.args)) {
      try {
        const res = await this.importSpotifyResource(
          cmd.args,
          "replace",
          requesterName,
          requesterId,
          { notifyChatOnFinish: true },
        );
        return res.message;
      } catch (err) {
        return (err as Error).message;
      }
    }
    const { song, error } = await this.resolvePlayQuery(cmd);
    if (error) return error;
    const song0 = song!;
    let why: string | undefined;
    const ok = await this.playSingleSong(song0, requesterName, requesterId, (failure, currentTrackContinues) => {
      why = currentTrackContinues
        ? `Could not restart ${song0.name}. The current track is still playing: ${failure.message}`
        : `Cannot play: ${song0.name} — ${failure.message}`;
    });
    if (!ok) return why ?? `Cannot play: ${song0.name}`;
    const current = this.queue.current();
    return `Now playing: ${current?.name ?? song0.name} - ${current?.artist ?? song0.artist}`;
  }

  /** Start the requested song before changing the queue or stopping FM. */
  async playSingleSong(
    song: QueuedSong,
    requesterName?: string,
    requesterId?: string,
    onFailure?: (failure: PlayFailure, currentTrackContinues?: boolean) => void,
  ): Promise<boolean> {
    const requested = this.withRequester(song, requesterName, requesterId);
    const previous = this.queue.current();
    const previousSession = previous && this.isSameSong(previous, requested)
      ? this.player.getPlaybackSessionId?.()
      : undefined;
    const keepQueue = this.config.playKeepsQueue && !this.queue.isEmpty();
    let failure: PlayFailure | undefined;
    const started = await this.resolveAndPlay(requested, reason => { failure = reason; }, () => {
      this.disableFmMode();
      if (keepQueue) {
        const currentIndex = this.queue.getCurrentIndex();
        const index = currentIndex < 0 ? this.queue.size() : currentIndex + 1;
        this.queue.addNext(requested);
        this.queue.playAt(index);
      } else {
        this.queue.clear();
        this.queue.add(requested);
        this.queue.play();
      }
    });
    if (!started) {
      const currentTrackContinues = previousSession !== undefined &&
        this.queue.current() === previous &&
        this.player.getPlaybackSessionId?.() === previousSession &&
        this.player.getState() === "playing";
      onFailure?.(failure ?? {
        platform: song.platform,
        songId: song.id,
        code: "unknown",
        message: "播放请求已取消",
      }, currentTrackContinues);
      return false;
    }
    if (!keepQueue) this.sweepLocalAudio("replaced");
    song.name = requested.name;
    return true;
  }

  /**
   * Load a saved song list into this bot's queue (#119). `replace` clears +
   * plays from the first track (exits FM, like a fresh collection load);
   * `append` adds to the end and only starts playing if the bot was idle
   * (never interrupts a playing track). Loaded songs are re-tagged with the
   * loader's name so play-history attribution stays correct.
   */
  async loadSavedQueue(
    songs: StoredSong[],
    mode: "replace" | "append",
    requesterName?: string,
  ): Promise<void> {
    const tagged = songs.map((s) =>
      this.withRequester({ ...(s as QueuedSong) }, requesterName),
    );
    if (mode === "replace") {
      this.player.stop();
      this.queue.clear();
      this.disableFmMode();
      for (const s of tagged) this.queue.add(s);
      this.sweepLocalAudio("queue_replaced");
      const first = this.queue.play();
      this.player.resetFailures();
      if (first) await this.resolveAndPlay(first);
    } else {
      const wasIdle = this.player.getState() === "idle";
      const startAt = this.queue.size();
      for (const s of tagged) this.queue.add(s);
      if (wasIdle && this.queue.size() > startAt) {
        this.queue.playAt(startAt);
        this.player.resetFailures();
        await this.resolveAndPlay(this.queue.current()!);
      }
    }
    this.emit("stateChange");
  }

  private async cmdAdd(cmd: ParsedCommand, requesterName?: string, requesterId?: string): Promise<string> {
    if (!cmd.args) return `Usage: ${this.config.commandPrefix}add <song name | #N | id <id> | URL>`;
    if (parseAppleMusicUrl(cmd.args)) {
      try {
        const res = await this.importAppleMusicPlaylist(
          cmd.args,
          "append",
          requesterName,
          requesterId,
          { notifyChatOnFinish: true },
        );
        return res.message;
      } catch (err) {
        return (err as Error).message;
      }
    }
    if (isSpotifyInput(cmd.args)) {
      try {
        const res = await this.importSpotifyResource(
          cmd.args,
          "append",
          requesterName,
          requesterId,
          { notifyChatOnFinish: true },
        );
        return res.message;
      } catch (err) {
        return (err as Error).message;
      }
    }
    const { song, error } = await this.resolvePlayQuery(cmd);
    if (error) return error;
    const s = song!;

    const wasIdle = this.player.getState() === "idle";
    this.queue.add(this.withRequester(s, requesterName, requesterId));

    // If nothing was playing, start this newly-added song immediately.
    // Matches /api/player/:id/add-by-id behavior so both add paths feel
    // the same to the user (add to idle bot → plays now).
    if (wasIdle) {
      this.queue.playAt(this.queue.size() - 1);
      this.player.resetFailures();
      const failure = await startTrackForCommand(this, this.queue.current());
      this.emit("stateChange");
      const current = this.queue.current();
      return failure ?? `Now playing: ${current?.name ?? s.name} - ${current?.artist ?? s.artist}`;
    }

    this.emit("stateChange");
    this.preAnalyzeNextTrack();
    return `Added to queue: ${s.name} - ${s.artist} (position ${this.queue.size()})`;
  }

  private async cmdPlayNext(cmd: ParsedCommand, requesterName?: string, requesterId?: string): Promise<string> {
    if (!cmd.args) return `Usage: ${this.config.commandPrefix}playnext <song name | #N | id <id> | URL>`;
    const amRef = parseAppleMusicUrl(cmd.args);
    if (amRef) {
      if (!this.appleMusicService) return "Apple Music 歌单解析服务未启用";
      try {
        const parsed =
          amRef.kind !== "playlist" && typeof this.appleMusicService.parseUrl === "function"
            ? await this.appleMusicService.parseUrl(cmd.args)
            : await this.appleMusicService.parsePlaylist(cmd.args);
        const kind = parsed.kind ?? amRef.kind;
        if (kind !== "song") {
          return `Apple Music ${kind === "album" ? "专辑" : "歌单"}请使用 ${this.config.commandPrefix}playlist、${this.config.commandPrefix}album 或 ${this.config.commandPrefix}add 导入`;
        }
        if (parsed.tracks.length === 0) return "未能在该 Apple Music 链接中解析出曲目";
        const res = await this.matchAndPlayAppleMusicTrack(
          parsed.tracks[0],
          "playNext",
          requesterName,
          requesterId,
        );
        return res.message;
      } catch (err) {
        return (err as Error).message;
      }
    }
    if (isSpotifyInput(cmd.args)) {
      try {
        const parsed = await this.spotifyLinkParser.parse(cmd.args);
        if (parsed.type !== "track") {
          return `Spotify ${parsed.type === "album" ? "专辑" : "歌单"}请使用 ${this.config.commandPrefix}playlist 或 ${this.config.commandPrefix}add 导入`;
        }
        if (parsed.tracks.length === 0) return "未能在该 Spotify 链接中解析出曲目";
        const res = await this.playSpotifyTrack(
          parsed.tracks[0],
          "playNext",
          requesterName,
          requesterId,
        );
        return res.message;
      } catch (err) {
        return (err as Error).message;
      }
    }
    const { song, error } = await this.resolvePlayQuery(cmd);
    if (error) return error;
    const s = song!;

    const wasIdle = this.player.getState() === "idle";
    // Capture the slot addNext WILL insert at, before mutating the queue.
    // addNext pushes when currentIndex<0 (slot = size); otherwise splices
    // at currentIndex+1. Using size-1 after addNext was wrong when the
    // queue had stale currentIndex>=0 while the player was idle (e.g.,
    // after natural track end without queue.clear()).
    const insertedAt =
      this.queue.getCurrentIndex() < 0
        ? this.queue.size()
        : this.queue.getCurrentIndex() + 1;
    this.queue.addNext(this.withRequester(s, requesterName, requesterId));

    if (wasIdle) {
      this.queue.playAt(insertedAt);
      this.player.resetFailures();
      const failure = await startTrackForCommand(this, this.queue.current());
      this.emit("stateChange");
      const current = this.queue.current();
      return failure ?? `Now playing: ${current?.name ?? s.name} - ${current?.artist ?? s.artist}`;
    }

    this.emit("stateChange");
    this.preAnalyzeNextTrack();
    return `Up next: ${s.name} - ${s.artist}`;
  }

  private cmdPause(): string {
    const recovery = this.streamRecovery;
    if (recovery && recovery.song === this.queue.current() && this.player.getState() === "idle") {
      recovery.pauseRequested = true;
    }
    this.player.pause();
    if (this.queue.current()?.platform === "spotify") {
      this.spotifyController.pause().catch((err) =>
        this.logger.warn({ err }, "Spotify pause failed"));
    }
    // User-initiated pause — clear auto-pause so occupancy won't auto-resume it.
    this.autoPaused = false;
    this.emit("stateChange");
    return "Paused";
  }

  private cmdResume(): string {
    const recovery = this.streamRecovery;
    const retryInterrupted = recovery && recovery.song === this.queue.current() &&
      recovery.session === this.player.getPlaybackSessionId() && !recovery.inFlight &&
      recovery.pauseRequested && this.player.getState() === "idle";
    if (recovery) recovery.pauseRequested = false;
    this.player.resume();
    // A lookup that failed while paused has no stream to resume. Re-enter
    // the bounded end/recovery handler instead of reporting success forever idle.
    if (retryInterrupted) this.player.emit("trackEnd");
    if (this.queue.current()?.platform === "spotify") {
      this.spotifyController.resume().catch((err) =>
        this.logger.warn({ err }, "Spotify resume failed"));
    }
    // User-initiated resume — drop any auto-pause flag.
    this.autoPaused = false;
    this.emit("stateChange");
    return "Resumed";
  }

  private cmdStop(): string {
    this.playbackRequest = undefined;
    // Read the current song BEFORE queue.clear() so we can tell whether the
    // sidecar needs stopping.
    const isSpotify = this.queue.current()?.platform === "spotify";
    if (isSpotify) {
      this.spotifyController.stop();
    }
    this.currentSourceIsSpotify = false;
    this.finishCurrentPlayingTrack?.(false);
    this.currentPlayingTrack = null;
    if (isSpotify) this.player.stop();
    else this.player.stopWithFade();
    this.jellyfinReporter?.onStop();
    this.autoPaused = false;
    this.queue.clear();
    this.sweepLocalAudio("stopped");
    this.disableFmMode();
    this.profileManager.onSongChange(null).catch((err) => {
      this.logger.warn({ err }, "Profile restore failed on stop");
    });
    this.emit("stateChange");
    return "Stopped and queue cleared";
  }

  async skipToNext(): Promise<{ ok: boolean; message: string }> {
    if (!this.connected) throw new Error("Bot is not connected to TeamSpeak");
    if (this.isAdvancing) return { ok: false, message: "正在切歌，请稍后" };
    let reason: string | undefined;
    const started = await this.playNext(3, failure => { reason = failure.message; });
    const current = this.queue.current();
    if (started && current) {
      return { ok: true, message: `Now playing: ${current.name} - ${current.artist}` };
    }
    return { ok: false, message: reason ?? (current ? "没有可播放的下一首" : "队列为空") };
  }

  private async cmdPrev(): Promise<string> {
    // Retry-skip up to 4 attempts: history can include failed songs
    // that playNext's auto-advance retry-skipped past, so a single
    // prev would otherwise land on an unplayable song and leave the
    // queue's currentIndex stuck mid-failure.
    for (let i = 0; i < 4; i++) {
      const prev = this.queue.prev();
      if (!prev) return "No previous song";
      const ok = await this.resolveAndPlay(prev);
      if (ok) return `Now playing: ${prev.name} - ${prev.artist}`;
    }
    return "Cannot play any previous songs (all failed to resolve)";
  }

  private cmdVol(cmd: ParsedCommand): string {
    const vol = parseInt(cmd.args, 10);
    if (isNaN(vol) || vol < 0 || vol > 100) return "Usage: !vol <0-100>";
    this.player.setVolume(vol);
    // Persist so the volume survives a restart (#125). Both the chat !vol command
    // and the WebUI/REST volume endpoint funnel through here, so one write covers
    // every entry point. Only volume is written — play mode is saved independently.
    this.persistVolume();
    this.emit("stateChange");
    return `Volume set to ${vol}%`;
  }

  /** Persist the current volume (#125). Best-effort: a DB error must never break
   *  the volume change itself. */
  private persistVolume(): void {
    try {
      this.database.saveVolume(this.id, this.player.getVolume());
    } catch (err) {
      this.logger.warn({ err }, "Failed to persist volume");
    }
  }

  /** Persist the current play mode (#125). Best-effort, mirrors persistVolume.
   *  Called ONLY from the explicit !mode command — NOT from FM/artist mode, whose
   *  Random/Loop switch is a transient side effect that must not overwrite the
   *  user's saved preference. */
  private persistPlayMode(): void {
    try {
      this.database.savePlayMode(this.id, this.queue.getMode());
    } catch (err) {
      this.logger.warn({ err }, "Failed to persist play mode");
    }
  }

  private cmdNow(): string {
    const song = this.queue.current();
    if (!song) return "Nothing is playing";
    return `Now playing: ${song.name} - ${song.artist} [${song.album}] (${song.platform})`;
  }

  private cmdQueue(): string {
    const songs = this.queue.list();
    if (songs.length === 0) return "Queue is empty";
    const currentIdx = this.queue.getCurrentIndex();
    const lines = songs.map((s, i) => {
      const marker = i === currentIdx ? "▶ " : "  ";
      return `${marker}${i + 1}. ${s.name} - ${s.artist}`;
    });
    return `Queue (${songs.length} songs, mode: ${this.queue.getMode()}):\n${lines.join("\n")}`;
  }

  private cmdClear(): string {
    this.playbackRequest = undefined;
    this.spotifyController.stop();
    this.currentSourceIsSpotify = false;
    this.finishCurrentPlayingTrack?.(false);
    this.currentPlayingTrack = null;
    this.player.stop();
    this.jellyfinReporter?.onStop();
    this.queue.clear();
    this.sweepLocalAudio("queue_cleared");
    this.disableFmMode();
    this.profileManager.onSongChange(null).catch((err) => {
      this.logger.warn({ err }, "Profile restore failed on clear");
    });
    this.emit("stateChange");
    return "Queue cleared";
  }

  private async cmdRemove(cmd: ParsedCommand): Promise<string> {
    const index = parseInt(cmd.args, 10) - 1;
    if (isNaN(index) || index < 0) return "Usage: !remove <number>";
    // Capture BEFORE the splice whether we're removing the currently-playing
    // Spotify track: queue.remove() decrements currentIndex, so getCurrentIndex()
    // is only meaningful pre-remove.
    const removingCurrentSpotify =
      index === this.queue.getCurrentIndex() && this.currentSourceIsSpotify;
    const removed = this.queue.remove(index);
    if (!removed) return "Invalid position";
    // Corner-case R3-2: removing the track the Spotify sidecar is decoding
    // right now leaves it running while queue.current() is no longer that
    // track. Since a spotify track has NO player self-EOF advance path, the
    // controller "trackEnded" handler would return early (current is no longer
    // spotify) and the bot would wedge in silence. Reconcile like cmdStop/skip:
    // tear the sidecar down, then advance to whatever is now current — or stop
    // cleanly if the queue is now empty (playNext's exhausted branch stops the
    // player). Non-current or non-spotify removals are untouched (a URL current
    // track self-heals via its own EOF).
    if (removingCurrentSpotify) {
      this.spotifyController.stop();
      this.currentSourceIsSpotify = false;
      this.player.stop();
      await this.playNext();
    }
    // Sweep after the entry is gone — the file is deleted only if no other
    // queue position (or bot) still references this upload.
    this.sweepLocalAudio("removed_from_queue");
    this.emit("stateChange");
    return `Removed: ${removed.name}`;
  }

  private cmdMode(cmd: ParsedCommand): string {
    const mode = PLAY_MODE_BY_VALUE[cmd.args];
    if (mode === undefined) return "Usage: !mode <seq|loop|random|rloop>";
    this.queue.setMode(mode);
    // Persist so the play mode survives a restart (#125). The chat !mode command
    // and the WebUI/REST mode endpoint both funnel through here.
    this.persistPlayMode();
    this.emit("stateChange");
    return `Play mode set to: ${cmd.args}`;
  }

  private async cmdPlaylist(cmd: ParsedCommand, requesterName?: string, requesterId?: string): Promise<string> {
    if (!cmd.args) return "Usage: !playlist <playlist name, ID or link>";

    // Apple Music 歌单/专辑/单曲链接优先拦截（不新增 applemusic 平台，跨平台匹配为真实国内平台曲目）
    if (parseAppleMusicUrl(cmd.args) || parseAppleMusicPlaylistUrl(cmd.args)) {
      try {
        const res = await this.importAppleMusicPlaylist(
          cmd.args,
          "replace",
          requesterName,
          requesterId,
          { notifyChatOnFinish: true },
        );
        return res.message;
      } catch (err) {
        return (err as Error).message;
      }
    }

    // Spotify 链接优先拦截（librespot 就绪时直接播放，否则自动降级跨平台匹配）
    if (isSpotifyInput(cmd.args)) {
      try {
        const res = await this.importSpotifyResource(
          cmd.args,
          "replace",
          requesterName,
          requesterId,
          { notifyChatOnFinish: true },
        );
        return res.message;
      } catch (err) {
        return (err as Error).message;
      }
    }

    // A playlist link (#160) names its own platform, so it wins over flags.
    // App share short links are followed one hop to the real URL first.
    let ref = parsePlaylistRef(cmd.args);
    if (!ref) {
      const shortLink = findShareShortLink(cmd.args);
      if (shortLink) {
        const target = await resolveShareLink(shortLink);
        ref = target ? parsePlaylistRef(target) : null;
        if (!ref) return "Could not open that share link — paste the full playlist link or its ID instead";
      }
    }
    if (ref) this.assertProviderEnabled(ref.platform);
    const provider = ref ? this.getProviderFor(ref.platform) : this.getProvider(cmd.flags);

    // Determine if input is a direct ID (numeric / Jellyfin GUID) or a name search
    const explicitId = provider.platform === "subsonic" ? /^id:\s*(\S+)$/i.exec(cmd.args)?.[1] : undefined;
    const id = explicitId ?? this.extractId(cmd.args);
    const isDirectId = this.looksLikeCollectionId(cmd.args);

    let playlistId: string;

    if (ref) {
      playlistId = ref.id;
    } else if (isDirectId || id !== cmd.args) {
      // Input is a direct ID or URL containing an ID — use existing logic
      playlistId = id;
    } else {
      // Name-based search
      const result = await provider.search(cmd.args);
      let playlists = result.playlists ?? [];

      // Also search user's personal playlists if logged in
      if (provider.getUserPlaylists) {
        try {
          const userPlaylists = await provider.getUserPlaylists();
          const query = cmd.args.toLowerCase();
          const matched = userPlaylists.filter(
            p => p.name.toLowerCase().includes(query)
          );
          // Merge: public results first (API-ranked), then user matches
          playlists = [...playlists, ...matched];
        } catch {
          // User playlists unavailable — continue with public results
        }
      }

      if (playlists.length === 0)
        return `No playlists found for: ${cmd.args}`;
      playlistId = playlists[0].id;
    }

    const songs = await provider.getPlaylistSongs(playlistId);
    if (songs.length === 0) return "Playlist is empty or not found";

    this.finishCurrentPlayingTrack?.(false);
    this.player.stop();
    this.queue.clear();
    this.disableFmMode();
    for (const song of songs) {
      this.queue.add(this.withRequester({ ...song, platform: provider.platform }, requesterName, requesterId));
    }
    const first = this.queue.play();
    const failure = await startTrackForCommand(this, first);
    this.sweepLocalAudio("queue_replaced");
    this.emit("stateChange");
    return failure ?? `Loaded ${songs.length} songs. Now playing: ${first?.name ?? "unknown"}`;
  }

  /**
   * Parse an Apple Music playlist URL and import its tracks by cross-platform
   * matching into NetEase / QQ / Kugou songs.
   *
   * - First playable track starts immediately (~1-3s).
   * - Short playlists (<= 15 tracks) complete synchronously.
   * - Large playlists (> 15 tracks) match the remaining tracks in controlled
   *   background batches (concurrency 3 + slight throttle), guarded by
   *   `PlayQueue.getClearGeneration()` and `lifecycleGeneration` so `!stop`,
   *   `!clear`, queue replacement, or disconnect immediately aborts background work.
   */
  async importAppleMusicPlaylist(
    url: string,
    mode: "replace" | "append" = "replace",
    requesterName?: string,
    requesterId?: string,
    options?: { notifyChatOnFinish?: boolean; batchDelayMs?: number },
  ): Promise<AppleMusicImportResult> {
    const emptyBreakdown = (): Record<AppleMusicMatchPlatform, number> => ({
      netease: 0,
      qq: 0,
      kugou: 0,
    });

    if (!this.appleMusicService) {
      return {
        ok: false,
        message: "Apple Music 歌单解析服务未启用",
        playlistName: "",
        totalCount: 0,
        matchedCount: 0,
        unmatchedCount: 0,
        backgroundPending: 0,
        breakdown: emptyBreakdown(),
      };
    }

    if (!this.connected) {
      return {
        ok: false,
        message: "Bot is not connected to TeamSpeak",
        playlistName: "",
        totalCount: 0,
        matchedCount: 0,
        unmatchedCount: 0,
        backgroundPending: 0,
        breakdown: emptyBreakdown(),
      };
    }

    const amRef = parseAppleMusicUrl(url);
    const playlist =
      amRef && amRef.kind !== "playlist" && typeof this.appleMusicService.parseUrl === "function"
        ? await this.appleMusicService.parseUrl(url)
        : await this.appleMusicService.parsePlaylist(url);
    const resolvedKind = playlist.kind ?? amRef?.kind ?? "playlist";
    const sourceLabel =
      resolvedKind === "album"
        ? "Apple Music 专辑"
        : resolvedKind === "song"
          ? "Apple Music 单曲"
          : "Apple Music 歌单";
    return BotInstance.prototype.importCrossPlatformTracks.call(this, {
      sourceLabel,
      collectionName: playlist.name,
      tracks: playlist.tracks,
      mode,
      requesterName,
      requesterId,
      options,
    });
  }

  private async importCrossPlatformTracks(params: {
    sourceLabel: string;
    collectionName: string;
    tracks: AppleMusicTrack[];
    mode: "replace" | "append";
    requesterName?: string;
    requesterId?: string;
    options?: { notifyChatOnFinish?: boolean; batchDelayMs?: number };
  }): Promise<AppleMusicImportResult> {
    const {
      sourceLabel,
      collectionName,
      tracks,
      mode,
      requesterName,
      requesterId,
      options,
    } = params;
    const emptyBreakdown = (): Record<AppleMusicMatchPlatform, number> => ({
      netease: 0,
      qq: 0,
      kugou: 0,
    });

    if (!this.appleMusicService) {
      return {
        ok: false,
        message: "跨平台匹配服务未启用",
        playlistName: collectionName,
        totalCount: tracks.length,
        matchedCount: 0,
        unmatchedCount: tracks.length,
        backgroundPending: 0,
        breakdown: emptyBreakdown(),
      };
    }

    if (tracks.length === 0) {
      return {
        ok: false,
        message: `${sourceLabel}「${collectionName}」为空`,
        playlistName: collectionName,
        totalCount: 0,
        matchedCount: 0,
        unmatchedCount: 0,
        backgroundPending: 0,
        breakdown: emptyBreakdown(),
      };
    }

    const breakdown = emptyBreakdown();
    let firstMatch: Awaited<ReturnType<AppleMusicPlaylistService["matchTrack"]>> = null;
    let firstIndex = -1;

    // Locate the first playable track before mutating the queue so an unmatchable
    // collection never destroys the user's currently playing queue.
    for (let i = 0; i < tracks.length; i++) {
      if (!this.connected) {
        return {
          ok: false,
          message: "Bot disconnected while matching playlist",
          playlistName: collectionName,
          totalCount: tracks.length,
          matchedCount: 0,
          unmatchedCount: i,
          backgroundPending: 0,
          breakdown,
        };
      }
      const matched = await this.appleMusicService
        .matchTrack(tracks[i], { verifyPlayable: true })
        .catch(() => null);
      if (matched) {
        firstMatch = matched;
        firstIndex = i;
        break;
      }
    }

    if (!firstMatch) {
      return {
        ok: false,
        message: `${sourceLabel}「${collectionName}」（共 ${tracks.length} 首）未能在已启用平台找到可播放曲目`,
        playlistName: collectionName,
        totalCount: tracks.length,
        matchedCount: 0,
        unmatchedCount: tracks.length,
        backgroundPending: 0,
        breakdown,
      };
    }

    breakdown[firstMatch.platform]++;
    let matchedCount = 1;
    let unmatchedCount = firstIndex;

    let clearGen = 0;
    const lifeGen = this.lifecycleGeneration;

    await this.runExclusive(async () => {
      const firstSong = this.withRequester(
        { ...firstMatch!.song },
        requesterName,
        requesterId,
      );
      if (mode === "replace") {
        this.finishCurrentPlayingTrack?.(false);
        this.player.stop();
        this.player.resetFailures();
        this.queue.clear();
        this.disableFmMode();
        clearGen = this.queue.getClearGeneration();
        this.queue.add(firstSong);
        const first = this.queue.play();
        if (first) await this.resolveAndPlay(first);
        this.sweepLocalAudio("queue_replaced");
        this.emit("stateChange");
      } else {
        clearGen = this.queue.getClearGeneration();
        const wasIdle = this.player.getState() === "idle";
        const insertIdx = this.queue.size();
        this.queue.add(firstSong);
        if (wasIdle) {
          this.queue.playAt(insertIdx);
          this.player.resetFailures();
          await this.resolveAndPlay(this.queue.current()!);
        } else {
          this.preAnalyzeNextTrack();
        }
        this.emit("stateChange");
      }
    });

    const remainingTracks = tracks.slice(firstIndex + 1);
    const isStillValid = () =>
      this.connected &&
      this.lifecycleGeneration === lifeGen &&
      this.queue.getClearGeneration() === clearGen;

    const batchDelayMs = options?.batchDelayMs ?? APPLE_MUSIC_BG_BATCH_DELAY_MS;
    const service = this.appleMusicService;

    const processRemaining = async (throttle: boolean): Promise<boolean> => {
      for (let i = 0; i < remainingTracks.length; i += APPLE_MUSIC_BG_CONCURRENCY) {
        if (!isStillValid()) return false;
        const batch = remainingTracks.slice(i, i + APPLE_MUSIC_BG_CONCURRENCY);
        const results = await Promise.all(
          batch.map((t) => service.matchTrack(t, { verifyPlayable: false }).catch(() => null)),
        );
        if (!isStillValid()) return false;

        let addedInBatch = 0;
        for (const res of results) {
          if (res) {
            breakdown[res.platform]++;
            matchedCount++;
            addedInBatch++;
            this.queue.add(
              this.withRequester({ ...res.song }, requesterName, requesterId),
            );
          } else {
            unmatchedCount++;
          }
        }

        if (addedInBatch > 0) {
          this.emit("stateChange");
        }

        if (
          throttle &&
          batchDelayMs > 0 &&
          i + APPLE_MUSIC_BG_CONCURRENCY < remainingTracks.length
        ) {
          await new Promise<void>((resolve) => setTimeout(resolve, batchDelayMs));
        }
      }
      return isStillValid();
    };

    // Short playlists (<= 15 tracks): finish synchronously and return full stats.
    if (tracks.length <= APPLE_MUSIC_SYNC_THRESHOLD) {
      await processRemaining(false);
      this.preAnalyzeNextTrack();
      const summaryParts = formatAppleMusicBreakdown(breakdown);
      const unmatchedSuffix = unmatchedCount > 0 ? `，未匹配 ${unmatchedCount} 首` : "";
      const summary =
        mode === "replace"
          ? `${sourceLabel}「${collectionName}」匹配完成：成功 ${matchedCount}/${tracks.length} 首${summaryParts ? `（${summaryParts}）` : ""}${unmatchedSuffix}，正在播放：${firstMatch.song.name}`
          : `${sourceLabel}「${collectionName}」已追加：成功 ${matchedCount}/${tracks.length} 首${summaryParts ? `（${summaryParts}）` : ""}${unmatchedSuffix}`;

      return {
        ok: true,
        message: summary,
        playlistName: collectionName,
        totalCount: tracks.length,
        matchedCount,
        unmatchedCount,
        backgroundPending: 0,
        breakdown,
      };
    }

    // Long playlists (> 15 tracks): continue matching remaining tracks in background.
    void (async () => {
      try {
        const completed = await processRemaining(true);
        if (!completed) {
          this.logger.info(
            { sourceLabel, collectionName, matchedCount, totalCount: tracks.length },
            "Cross-platform background playlist matching aborted (queue cleared or bot disconnected)",
          );
          return;
        }
        this.preAnalyzeNextTrack();
        const summaryParts = formatAppleMusicBreakdown(breakdown);
        const unmatchedSuffix = unmatchedCount > 0 ? `，未匹配 ${unmatchedCount} 首` : "";
        const finishMsg = `${sourceLabel}「${collectionName}」匹配完成：成功 ${matchedCount}/${tracks.length} 首${summaryParts ? `（${summaryParts}）` : ""}${unmatchedSuffix}`;
        this.logger.info(
          { sourceLabel, collectionName, matchedCount, unmatchedCount, breakdown },
          "Cross-platform background playlist matching completed",
        );
        if (options?.notifyChatOnFinish && this.connected) {
          await this.tsClient.sendTextMessage(finishMsg).catch((err) => {
            this.logger.warn({ err }, "Failed to send cross-platform summary to TS chat");
          });
        }
      } catch (err) {
        this.logger.warn({ err, sourceLabel, collectionName }, "Cross-platform background matching error");
      }
    })();

    const immediateMsg =
      mode === "replace"
        ? `已开播${sourceLabel}「${collectionName}」首曲：${firstMatch.song.name} - ${firstMatch.song.artist}（共 ${tracks.length} 首，其余 ${remainingTracks.length} 首正在后台匹配入队...）`
        : `已开始追加${sourceLabel}「${collectionName}」（共 ${tracks.length} 首，已入队 1 首，其余 ${remainingTracks.length} 首正在后台匹配...）`;

    return {
      ok: true,
      message: immediateMsg,
      playlistName: collectionName,
      totalCount: tracks.length,
      matchedCount,
      unmatchedCount,
      backgroundPending: remainingTracks.length,
      breakdown,
    };
  }

  /**
   * Parse a Spotify playlist / album / track URL and play it:
   * - When Spotify (librespot) is genuinely ready (`isPlaybackReady()`), stream
   *   directly as native `platform: "spotify"` tracks.
   * - Otherwise, fall back seamlessly to the Apple Music cross-platform matching
   *   route (NetEase / QQ / Kugou).
   */
  async importSpotifyResource(
    rawUrl: string,
    mode: "replace" | "append" = "replace",
    requesterName?: string,
    requesterId?: string,
    options?: { notifyChatOnFinish?: boolean; batchDelayMs?: number },
  ): Promise<SpotifyImportResult> {
    const emptyBreakdown = (): Record<AppleMusicMatchPlatform, number> => ({
      netease: 0,
      qq: 0,
      kugou: 0,
    });

    const directReady = this.spotifyController.isPlaybackReady();

    if (!this.connected) {
      return {
        ok: false,
        playbackMode: directReady ? "direct" : "cross-platform",
        message: "Bot is not connected to TeamSpeak",
        playlistName: "",
        totalCount: 0,
        matchedCount: 0,
        unmatchedCount: 0,
        backgroundPending: 0,
        breakdown: emptyBreakdown(),
      };
    }

    const resource = await this.spotifyLinkParser.parse(rawUrl);
    const kindLabel =
      resource.type === "album"
        ? "Spotify 专辑"
        : resource.type === "track"
          ? "Spotify 单曲"
          : "Spotify 歌单";

    if (resource.tracks.length === 0) {
      return {
        ok: false,
        playbackMode: directReady ? "direct" : "cross-platform",
        resourceType: resource.type,
        message: `${kindLabel}「${resource.name}」为空`,
        playlistName: resource.name,
        totalCount: 0,
        matchedCount: 0,
        unmatchedCount: 0,
        backgroundPending: 0,
        breakdown: emptyBreakdown(),
      };
    }

    // Route A: Spotify (librespot) is genuinely ready -> direct native playback
    if (directReady) {
      const songs: Song[] = resource.tracks.map((t) => ({
        id: t.id,
        name: t.name,
        artist: t.artist,
        album: t.album,
        duration: t.duration,
        coverUrl: t.coverUrl,
        platform: "spotify",
      }));

      if (resource.type === "track") {
        const res = await this.playSpotifyTrack(
          resource.tracks[0],
          mode === "append" ? "add" : "play",
          requesterName,
          requesterId,
        );
        return {
          ok: res.ok,
          playbackMode: "direct",
          resourceType: "track",
          message: res.message,
          playlistName: resource.name,
          totalCount: 1,
          matchedCount: res.ok ? 1 : 0,
          unmatchedCount: res.ok ? 0 : 1,
          backgroundPending: 0,
          breakdown: emptyBreakdown(),
        };
      }

      const playResult = await this.runExclusive(async () => {
        if (mode === "replace") {
          this.finishCurrentPlayingTrack?.(false);
          this.player.stop();
          this.player.resetFailures();
          this.queue.clear();
          this.disableFmMode();
          for (const s of songs) {
            this.queue.add(this.withRequester(s, requesterName, requesterId));
          }
          this.sweepLocalAudio("queue_replaced");
          const qMode = this.queue.getMode();
          const first =
            qMode === "random" || qMode === "rloop"
              ? this.queue.playAt(Math.floor(Math.random() * this.queue.size()))
              : this.queue.play();
          this.emit("stateChange");
          let failure: PlayFailure | undefined;
          let started = first
            ? await this.resolveAndPlay(first, (f) => {
                failure = f;
              })
            : false;
          if (first && !started && this.queue.current() === first) {
            started = await this.playNext(10, (f) => {
              failure = f;
            });
          }
          const playing = this.queue.current();
          return started && playing
            ? {
                ok: true,
                message: `${kindLabel}「${resource.name}」已加载 ${songs.length} 首（Spotify 直接播放），正在播放：${playing.name}`,
              }
            : {
                ok: false,
                message: `${kindLabel}「${resource.name}」已加载 ${songs.length} 首，但无法开始播放${failure?.message ? `：${failure.message}` : "。"}`,
              };
        }

        // append
        const wasIdle = this.player.getState() === "idle";
        const startAt = this.queue.size();
        for (const s of songs) {
          this.queue.add(this.withRequester(s, requesterName, requesterId));
        }
        this.emit("stateChange");

        if (wasIdle && this.queue.size() > startAt) {
          const first = this.queue.playAt(startAt);
          this.player.resetFailures();
          let failure: PlayFailure | undefined;
          let started = first
            ? await this.resolveAndPlay(first, (f) => {
                failure = f;
              })
            : false;
          if (first && !started && this.queue.current() === first) {
            started = await this.playNext(10, (f) => {
              failure = f;
            });
          }
          const playing = this.queue.current();
          return started && playing
            ? {
                ok: true,
                message: `已追加${kindLabel}「${resource.name}」${songs.length} 首（Spotify 直接播放），正在播放：${playing.name}`,
              }
            : {
                ok: false,
                message: `已追加${kindLabel}「${resource.name}」${songs.length} 首，但无法开始播放${failure?.message ? `：${failure.message}` : "。"}`,
              };
        }

        return {
          ok: true,
          message: `已追加${kindLabel}「${resource.name}」${songs.length} 首到队列（Spotify 直接播放）`,
        };
      });

      return {
        ok: playResult.ok,
        playbackMode: "direct",
        resourceType: resource.type,
        message: playResult.message,
        playlistName: resource.name,
        totalCount: songs.length,
        matchedCount: songs.length,
        unmatchedCount: 0,
        backgroundPending: 0,
        breakdown: emptyBreakdown(),
      };
    }

    // Route B: Spotify (librespot) not ready -> Apple Music-style cross-platform matching
    if (resource.type === "track") {
      const res = await this.matchAndPlayAppleMusicTrack(
        resource.tracks[0],
        mode === "append" ? "add" : "play",
        requesterName,
        requesterId,
      );
      const breakdown = emptyBreakdown();
      const matchedPlat = res.matchedSong?.platform;
      if (res.ok && (matchedPlat === "netease" || matchedPlat === "qq" || matchedPlat === "kugou")) {
        breakdown[matchedPlat] = 1;
      }
      return {
        ok: res.ok,
        playbackMode: "cross-platform",
        resourceType: "track",
        message: res.message,
        playlistName: resource.name,
        totalCount: 1,
        matchedCount: res.ok ? 1 : 0,
        unmatchedCount: res.ok ? 0 : 1,
        backgroundPending: 0,
        breakdown,
      };
    }

    const crossRes = await BotInstance.prototype.importCrossPlatformTracks.call(this, {
      sourceLabel: kindLabel,
      collectionName: resource.name,
      tracks: resource.tracks,
      mode,
      requesterName,
      requesterId,
      options,
    });

    return {
      ...crossRes,
      playbackMode: "cross-platform",
      resourceType: resource.type,
    };
  }

  /**
   * Play / playNext / add a single parsed Spotify track:
   * - Direct native playback when librespot is ready and track has a valid Spotify ID.
   * - Cross-platform match fallback otherwise.
   */
  async playSpotifyTrack(
    track: SpotifyParsedTrack,
    action: "play" | "playNext" | "add",
    requesterName?: string,
    requesterId?: string,
  ): Promise<SpotifyTrackActionResult> {
    if (!this.connected) {
      return { ok: false, message: "Bot is not connected to TeamSpeak" };
    }

    const canDirect =
      this.spotifyController.isPlaybackReady() &&
      /^[0-9A-Za-z]{16,32}$/.test(track.id ?? "");

    if (!canDirect) {
      const res = await this.matchAndPlayAppleMusicTrack(
        track,
        action,
        requesterName,
        requesterId,
      );
      return { ...res, playbackMode: "cross-platform" };
    }

    const song: Song = {
      id: track.id,
      name: track.name,
      artist: track.artist,
      album: track.album,
      duration: track.duration,
      coverUrl: track.coverUrl,
      platform: "spotify",
    };

    return this.runExclusive(async () => {
      if (action === "play") {
        const ok = await this.playSingleSong({ ...song }, requesterName, requesterId);
        return {
          ok,
          playbackMode: "direct" as const,
          matchedSong: song,
          message: ok
            ? `正在播放 [Spotify]：${song.name} - ${song.artist}`
            : `无法通过 Spotify 播放：${song.name}`,
        };
      }

      if (action === "playNext") {
        const wasIdle = this.player.getState() === "idle";
        const insertedAt =
          this.queue.getCurrentIndex() < 0
            ? this.queue.size()
            : this.queue.getCurrentIndex() + 1;
        this.queue.addNext(this.withRequester({ ...song }, requesterName, requesterId));
        if (wasIdle) {
          this.queue.playAt(insertedAt);
          this.player.resetFailures();
          const ok = await this.resolveAndPlay(this.queue.current()!);
          this.emit("stateChange");
          return {
            ok,
            playbackMode: "direct" as const,
            matchedSong: song,
            message: ok
              ? `正在播放 [Spotify]：${song.name} - ${song.artist}`
              : `无法通过 Spotify 播放：${song.name}`,
          };
        }
        this.emit("stateChange");
        return {
          ok: true,
          playbackMode: "direct" as const,
          matchedSong: song,
          message: `已加入下一首 [Spotify]：${song.name} - ${song.artist}`,
        };
      }

      // action === "add"
      const wasIdle = this.player.getState() === "idle";
      this.queue.add(this.withRequester({ ...song }, requesterName, requesterId));
      if (wasIdle) {
        this.queue.playAt(this.queue.size() - 1);
        this.player.resetFailures();
        const ok = await this.resolveAndPlay(this.queue.current()!);
        this.emit("stateChange");
        return {
          ok,
          playbackMode: "direct" as const,
          matchedSong: song,
          message: ok
            ? `正在播放 [Spotify]：${song.name} - ${song.artist}`
            : `无法通过 Spotify 播放：${song.name}`,
        };
      }
      this.emit("stateChange");
      return {
        ok: true,
        playbackMode: "direct" as const,
        matchedSong: song,
        message: `已加入队列 [Spotify]：${song.name} - ${song.artist}`,
      };
    });
  }

  /**
   * Match a single Apple Music track on demand and execute play / playNext / add.
   */
  async matchAndPlayAppleMusicTrack(
    track: AppleMusicTrack,
    action: "play" | "playNext" | "add",
    requesterName?: string,
    requesterId?: string,
  ): Promise<AppleMusicTrackActionResult> {
    if (!this.appleMusicService) {
      return { ok: false, message: "Apple Music 歌单解析服务未启用" };
    }
    if (!this.connected) {
      return { ok: false, message: "Bot is not connected to TeamSpeak" };
    }

    const matched = await this.appleMusicService.matchTrack(track, { verifyPlayable: true });
    if (!matched) {
      return {
        ok: false,
        message: `未能在已启用平台找到可播放曲目：${track.name} - ${track.artist}`,
      };
    }

    const platformLabel = APPLE_MUSIC_PLATFORM_LABELS[matched.platform];
    const song = matched.song;

    return this.runExclusive(async () => {
      if (action === "play") {
        const songToPlay = { ...song };
        const ok = await this.playSingleSong(songToPlay, requesterName, requesterId);
        return {
          ok,
          matchedSong: song,
          message: ok
            ? `已匹配 [${platformLabel}] 正在播放：${song.name} - ${song.artist}`
            : `已匹配 [${platformLabel}] 但无法播放：${song.name}`,
        };
      }

      if (action === "playNext") {
        const wasIdle = this.player.getState() === "idle";
        const insertedAt =
          this.queue.getCurrentIndex() < 0
            ? this.queue.size()
            : this.queue.getCurrentIndex() + 1;
        this.queue.addNext(this.withRequester({ ...song }, requesterName, requesterId));
        if (wasIdle) {
          this.queue.playAt(insertedAt);
          this.player.resetFailures();
          const ok = await this.resolveAndPlay(this.queue.current()!);
          this.emit("stateChange");
          return {
            ok,
            matchedSong: song,
            message: ok
              ? `已匹配 [${platformLabel}] 正在播放：${song.name} - ${song.artist}`
              : `已匹配 [${platformLabel}] 但无法播放：${song.name}`,
          };
        }
        this.emit("stateChange");
        this.preAnalyzeNextTrack();
        return {
          ok: true,
          matchedSong: song,
          message: `已匹配 [${platformLabel}] 加入下一首：${song.name} - ${song.artist}`,
        };
      }

      // action === "add"
      const wasIdle = this.player.getState() === "idle";
      this.queue.add(this.withRequester({ ...song }, requesterName, requesterId));
      if (wasIdle) {
        this.queue.playAt(this.queue.size() - 1);
        this.player.resetFailures();
        const ok = await this.resolveAndPlay(this.queue.current()!);
        this.emit("stateChange");
        return {
          ok,
          matchedSong: song,
          message: ok
            ? `已匹配 [${platformLabel}] 正在播放：${song.name} - ${song.artist}`
            : `已匹配 [${platformLabel}] 但无法播放：${song.name}`,
        };
      }
      this.emit("stateChange");
      this.preAnalyzeNextTrack();
      return {
        ok: true,
        matchedSong: song,
        message: `已匹配 [${platformLabel}] 加入队列：${song.name} - ${song.artist}`,
      };
    });
  }

  private async cmdAlbum(cmd: ParsedCommand, requesterName?: string, requesterId?: string): Promise<string> {
    if (!cmd.args) return "Usage: !album <album name or ID>";
    if (parseAppleMusicUrl(cmd.args)) {
      try {
        const res = await this.importAppleMusicPlaylist(
          cmd.args,
          "replace",
          requesterName,
          requesterId,
          { notifyChatOnFinish: true },
        );
        return res.message;
      } catch (err) {
        return (err as Error).message;
      }
    }
    if (isSpotifyInput(cmd.args)) {
      try {
        const res = await this.importSpotifyResource(
          cmd.args,
          "replace",
          requesterName,
          requesterId,
          { notifyChatOnFinish: true },
        );
        return res.message;
      } catch (err) {
        return (err as Error).message;
      }
    }
    const provider = this.getProvider(cmd.flags);

    const explicitId = provider.platform === "subsonic" ? /^id:\s*(\S+)$/i.exec(cmd.args)?.[1] : undefined;
    const id = explicitId ?? this.extractId(cmd.args);
    const isDirectId = this.looksLikeCollectionId(cmd.args);

    let albumId: string;

    if (isDirectId || id !== cmd.args) {
      // Input is a direct ID (numeric / Jellyfin GUID) or URL containing an ID — use directly
      albumId = id;
    } else {
      // Name-based search
      const result = await provider.search(cmd.args);
      const albums = result.albums ?? [];
      if (albums.length === 0)
        return `No albums found for: ${cmd.args}`;
      albumId = albums[0].id;
    }

    const songs = await provider.getAlbumSongs(albumId);
    if (songs.length === 0) return "Album is empty or not found";

    this.finishCurrentPlayingTrack?.(false);
    this.player.stop();
    this.queue.clear();
    this.disableFmMode();
    for (const song of songs) {
      this.queue.add(this.withRequester({ ...song, platform: provider.platform }, requesterName, requesterId));
    }
    const first = this.queue.play();
    const failure = await startTrackForCommand(this, first);
    this.sweepLocalAudio("queue_replaced");
    this.emit("stateChange");
    return failure ?? `Loaded ${songs.length} songs. Now playing: ${first?.name ?? "unknown"}`;
  }

  private async cmdFm(cmd: ParsedCommand, requesterName?: string, requesterId?: string): Promise<string> {
    return this.startFm(this.getProvider(cmd.flags), requesterName, undefined, requesterId);
  }

  async startFm(
    provider: MusicProvider = this.neteaseProvider,
    requesterName?: string,
    cookieOverride?: string,
    requesterId?: string,
  ): Promise<string> {
    // Match the !fm chat-command guard: refuse before mutating the queue when
    // offline, so the web /fm route can't wipe the queue + flip into FM mode
    // while nothing can actually play.
    if (!this.connected) {
      return "Bot is not connected to TeamSpeak";
    }
    if (!provider.getPersonalFm) {
      return `Personal FM is not available for ${provider.platform}`;
    }
    let songs: Song[] = [];
    try {
      songs = await provider.getPersonalFm(cookieOverride);
    } catch {
      // fall back below
    }
    // 若个人 cookie 拉取结果为空，且指定了 cookieOverride，自动降级回退到全局账号 cookie
    if (songs.length === 0 && cookieOverride) {
      this.logger.info("Personal cookie returned no FM songs, falling back to global account");
      try {
        songs = await provider.getPersonalFm();
      } catch {
        // ignore
      }
    }
    if (songs.length === 0)
      return "No FM songs available (need to login first)";

    this.finishCurrentPlayingTrack?.(false);
    this.player.stop();
    this.queue.clear();
    for (const song of songs) {
      this.queue.add(this.withRequester({ ...song, platform: provider.platform }, requesterName, requesterId));
    }
    this.queue.setMode(PlayMode.Sequential);
    this.isFmMode = true;
    this.fmProvider = provider;
    this.fmRequesterName = requesterName?.trim() || undefined;
    this.fmCookieOverride = cookieOverride;
    this.player.resetFailures();

    let currentTrack = this.queue.play();
    let started = false;
    const maxAttempts = 6;
    for (let attempt = 0; attempt < maxAttempts && this.connected; attempt++) {
      if (!currentTrack) {
        await this.refillFm();
        currentTrack = this.queue.next();
        if (!currentTrack) break;
      }
      started = await this.resolveAndPlay(currentTrack);
      if (started) break;
      this.logger.info(
        { songId: currentTrack.id, name: currentTrack.name, attempt },
        "FM song unplayable (VIP/copyright), skipping to next",
      );
      currentTrack = this.queue.next();
    }

    this.sweepLocalAudio("queue_replaced");
    this.emit("stateChange");

    const label = provider.platform === "qq" ? "QQ Radar FM" : "Personal FM";
    if (!started || !currentTrack) {
      this.disableFmMode();
      this.player.stop();
      return `Failed to start ${label}: all recommended songs are unavailable or require VIP`;
    }

    return `${label} started: ${currentTrack.name} - ${currentTrack.artist}`;
  }

  private async cmdArtist(cmd: ParsedCommand, requesterName?: string, requesterId?: string): Promise<string> {
    if (!cmd.args) return "Usage: !artist <artist name>";
    const provider = this.getProvider(cmd.flags);
    const result = await provider.search(cmd.args, 50);
    if (result.songs.length === 0)
      return `No results found for artist: ${cmd.args}`;

    const query = cmd.args.toLowerCase();
    let filtered = result.songs.filter(
      s => s.artist.toLowerCase().includes(query)
    );

    // Fallback to unfiltered results if filtering drops everything
    if (filtered.length === 0) {
      filtered = result.songs.slice(0, 20);
    }

    this.finishCurrentPlayingTrack?.(false);
    this.player.stop();
    this.queue.clear();
    this.disableFmMode();
    for (const song of filtered) {
      this.queue.add(this.withRequester({ ...song, platform: provider.platform }, requesterName, requesterId));
    }
    this.queue.setMode(PlayMode.Loop);
    this.player.resetFailures();

    const first = this.queue.play();
    const failure = await startTrackForCommand(this, first);
    this.sweepLocalAudio("queue_replaced");
    this.emit("stateChange");
    return failure ?? `Artist mode: ${cmd.args} — ${filtered.length} songs loaded. Now playing: ${first?.name ?? "unknown"}`;
  }

  private async refillFm(): Promise<void> {
    const provider = this.fmProvider;
    if (!this.isFmMode || !provider?.getPersonalFm) return;
    try {
      let songs: Song[] = [];
      try {
        songs = await provider.getPersonalFm(this.fmCookieOverride);
      } catch {
        // fall back below
      }
      if (songs.length === 0 && this.fmCookieOverride) {
        try {
          songs = await provider.getPersonalFm();
        } catch {
          // ignore
        }
      }
      if (songs.length === 0) return;

      // 查重：过滤掉当前队列中已存在的同平台同ID歌曲，避免由于接口重复返回导致 123123 重复入队
      const currentSongs = this.queue.list();
      const existingKeys = new Set(currentSongs.map((s) => `${s.platform}:${s.id}`));
      const uniqueSongs = songs.filter((s) => !existingKeys.has(`${provider.platform}:${s.id}`));

      if (uniqueSongs.length === 0) {
        this.logger.debug(
          { fetched: songs.length, platform: provider.platform },
          "FM refill returned already-queued songs, skipped to avoid duplication",
        );
        return;
      }

      for (const song of uniqueSongs) {
        this.queue.add(this.withRequester({ ...song, platform: provider.platform }, this.fmRequesterName));
      }
      this.logger.debug({ count: uniqueSongs.length, platform: provider.platform }, "FM queue refilled");
    } catch (err) {
      this.logger.error({ err }, "Failed to refill FM queue");
    }
  }

  private async cmdVote(msg?: TS3TextMessage): Promise<string> {
    if (!msg) return "Vote can only be used in TeamSpeak";
    this.voteSkipUsers.add(msg.invokerUid);
    const clients = await this.tsClient.getClientsInChannel();
    const totalUsers = clients.length - 1; // exclude the bot itself
    // At least 1 vote is always required — otherwise a single voter in an
    // otherwise empty channel (or a transient clients.length=1 race) could
    // unanimously "win" with needed=0.
    const needed = Math.max(1, Math.ceil(totalUsers / 2));
    const votes = this.voteSkipUsers.size;

    if (votes >= needed) {
      this.voteSkipUsers.clear();
      this.playNext().catch((err) => {
        this.logger.error({ err }, "playNext failed after vote skip");
      });
      return `Vote passed (${votes}/${needed}). Skipping to next song.`;
    }
    return `Vote to skip: ${votes}/${needed} (need ${needed - votes} more)`;
  }

  private async cmdLyrics(): Promise<string> {
    const song = this.queue.current();
    if (!song) return "Nothing is playing";
    const provider = this.getProviderFor(song.platform);
    const lyrics = await provider.getLyrics(song.id);
    if (lyrics.length === 0) return "No lyrics available";
    // Include the FULL lyrics (the send path chunks them under the message
    // cap). Cap only to avoid pathological spam — far above any normal song.
    const MAX_LYRIC_LINES = 200;
    const lines = lyrics.slice(0, MAX_LYRIC_LINES).map((l) => l.text);
    return `Lyrics for ${song.name}:\n${lines.join("\n")}`;
  }

  private async cmdMove(cmd: ParsedCommand): Promise<string> {
    if (!cmd.args) return "Usage: !move <channel name or ID>";
    await this.tsClient.joinChannel(cmd.args);
    return `Moved to channel: ${cmd.args}`;
  }

  private async cmdFollow(msg?: TS3TextMessage): Promise<string> {
    if (!msg) return "Follow can only be used in TeamSpeak";
    return "Following you to your channel";
  }

  // ─── Saved queues (chat side, #119) ──────────────────────────────────────
  // TeamSpeak users have no WebUI account, so chat save/load always uses the
  // reserved SHARED_QUEUE_OWNER bucket. All three commands are inert (reply
  // "此功能未启用") unless the admin enabled savedQueuesEnabled.

  private savedQueuesGuard(): string | null {
    return this.config.savedQueuesEnabled ? null : "此功能未启用";
  }

  private cmdSaveQueue(cmd: ParsedCommand): string {
    const off = this.savedQueuesGuard();
    if (off) return off;
    const name = cmd.args.trim();
    if (!name) return `Usage: ${this.config.commandPrefix}save <名称>`;
    const songs = this.queue.list();
    if (songs.length === 0) return "队列为空，无法保存";
    try {
      const saved = this.database.saveQueue(SHARED_QUEUE_OWNER, name, songs);
      return `已保存队列「${name}」（${saved.songCount} 首）`;
    } catch (err) {
      return `保存失败：${(err as Error).message}`;
    }
  }

  private async cmdLoadQueue(cmd: ParsedCommand): Promise<string> {
    const off = this.savedQueuesGuard();
    if (off) return off;
    const name = cmd.args.trim();
    if (!name) return `Usage: ${this.config.commandPrefix}load [-a] <名称>`;
    const meta = this.database
      .listSavedQueues(SHARED_QUEUE_OWNER, false)
      .find((q) => q.name === name);
    const full = meta ? this.database.getSavedQueue(meta.id) : null;
    if (!full) return `找不到已保存队列「${name}」`;
    const mode = cmd.flags.has("a") ? "append" : "replace";
    await this.loadSavedQueue(full.songs, mode);
    return mode === "append"
      ? `已追加「${name}」（${full.songs.length} 首）到队列`
      : `已加载「${name}」（${full.songs.length} 首）`;
  }

  private cmdListQueues(): string {
    const off = this.savedQueuesGuard();
    if (off) return off;
    const list = this.database.listSavedQueues(SHARED_QUEUE_OWNER, false);
    if (list.length === 0) return "还没有已保存的队列";
    return ["已保存队列：", ...list.map((q) => `• ${q.name}（${q.songCount} 首）`)].join("\n");
  }

  // ─── Live-queue persistence (Feature 2, #119) ────────────────────────────

  /** Synchronous snapshot writer. Persists the live queue (or clears the row
   *  when empty). Best-effort — a DB failure logs and never interrupts play. */
  private persistQueueSnapshot(): void {
    if (!this.config.savedQueuesEnabled) return;
    try {
      const snap = this.queue.snapshot();
      if (snap.songs.length === 0) {
        this.database.clearQueueState(this.id);
        return;
      }
      this.database.saveQueueState({
        botId: this.id,
        songs: snap.songs,
        currentIndex: snap.currentIndex,
        mode: snap.mode,
        isFmMode: this.isFmMode,
        fmPlatform: this.isFmMode && this.fmProvider ? this.fmProvider.platform : "",
      });
    } catch (err) {
      this.logger.warn({ err }, "queue snapshot persist failed");
    }
  }

  /** Debounce the snapshot writer (~1s) off the stateChange firehose. */
  private scheduleQueueSnapshot(): void {
    if (!this.config.savedQueuesEnabled) return;
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    this.snapshotTimer = setTimeout(() => this.persistQueueSnapshot(), 1000);
    // Don't keep the event loop alive just for a pending snapshot.
    this.snapshotTimer.unref?.();
  }

  /** Restore + resume the live queue after (re)connect. Best-effort: resumes
   *  the current track from its START (URLs are re-resolved; no persisted
   *  elapsed). Spotify resume depends on the sidecar being available. */
  private async restoreQueueFromSnapshot(): Promise<void> {
    if (!this.config.savedQueuesEnabled) return;
    let st;
    try {
      st = this.database.getQueueState(this.id);
    } catch (err) {
      this.logger.warn({ err }, "queue snapshot restore failed to read state");
      return;
    }
    if (!st || st.songs.length === 0) return;
    this.queue.restore({
      songs: st.songs,
      currentIndex: st.currentIndex,
      mode: st.mode as PlayMode,
    });
    if (st.isFmMode && st.fmPlatform) {
      this.isFmMode = true;
      this.fmProvider = this.getProviderFor(st.fmPlatform as Platform);
    }
    const current = this.queue.current();
    if (current) {
      this.player.resetFailures();
      await this.resolveAndPlay(current);
    }
    this.logger.info(
      { count: st.songs.length, index: st.currentIndex },
      "Restored live queue from snapshot",
    );
  }

  private cmdHelp(): string {
    const p = this.config.commandPrefix;
    const def = defaultPlatform(this.config);
    // Only advertise source flags whose provider is actually enabled.
    const flagHelp = BotInstance.FLAG_PLATFORMS.filter(([, platform]) =>
      isProviderEnabled(this.config, platform),
    )
      .map(([flag, platform]) => `-${flag}=${platform}`)
      .join(" ");
    return [
      "TSMusicBot Commands:",
      `${p}play <song>  — Search and play (default source: ${def})`,
      ...(flagHelp ? [`  Source flags: ${flagHelp}`] : []),
      `${p}search <name> — List top matches to pick a specific (same-name) song`,
      `${p}play #N       — Play the Nth result of the last ${p}search`,
      `${p}play id <id> — Play an exact song by id / URL`,
      `${p}add <song>   — Add to queue (also accepts #N / id <id> / URL)`,
      `${p}playnext <song> — Insert as next song (alias: ${p}pn)`,
      `${p}pause/resume — Pause/resume`,
      `${p}next/prev    — Next/previous`,
      `${p}stop         — Stop and clear queue`,
      `${p}vol <0-100>  — Set volume`,
      `${p}queue        — Show queue`,
      `${p}remove <pos> — Remove song at position (see ${p}queue)`,
      `${p}mode <seq|loop|random|rloop> — Play mode`,
      `${p}playlist <name or id> — Load playlist by name or ID`,
      `${p}album <name or id> — Load album`,
      `${p}fm           — Personal FM (default source: ${def}; source flags work too)`,
      `${p}artist <name> — Play songs by artist (loop)`,
      ...(this.config.savedQueuesEnabled
        ? [
            `${p}save <名称>  — Save current queue`,
            `${p}load [-a] <名称> — Load a saved queue (-a appends)`,
            `${p}queues       — List saved queues`,
          ]
        : []),
      `${p}vote         — Vote to skip`,
      `${p}lyrics       — Show lyrics`,
      `${p}now          — Current song info`,
      `${p}help         — This help message`,
    ].join("\n");
  }

  /**
   * Advance the queue and play the next song. If the resolved URL fails
   * (e.g., copyright/region restrictions for QQ), skips up to `maxRetries`
   * more songs looking for a playable one. Public so REST endpoints that
   * seed the queue can fall back to this retry-skip behavior.
   *
   * Returns true if a song actually started playing, false otherwise.
   */
  async playNext(maxRetries = 3, onFailure?: (failure: PlayFailure) => void): Promise<boolean> {
    if (this.isAdvancing || !this.connected) return false;
    this.isAdvancing = true;
    let started = false;
    try {
      if (this.player.getState() !== "idle") this.player.stop(true);
      this.voteSkipUsers.clear();
      // 在 FM 模式下保障至少 6 轮跳过重试（支持跨批次 refill），确保连续受限曲目能被自动跳过
      const effectiveRetries = this.isFmMode ? Math.max(maxRetries, 6) : maxRetries;
      const next = this.queue.next();
      if (next) {
        started = await this.resolveAndPlay(next, onFailure);
        if (!started) {
          for (let i = 0; i < effectiveRetries && this.connected; i++) {
            let retry = this.queue.next();
            if (!retry && this.isFmMode) {
              await this.refillFm();
              retry = this.queue.next();
            }
            if (!retry) break;
            if (await this.resolveAndPlay(retry, onFailure)) {
              started = true;
              break;
            }
          }
        }
        if (!started) {
          this.player.stop();
          this.profileManager.onSongChange(null).catch(() => {});
        } else if (this.isFmMode && this.queue.unplayedCount() <= 3) {
          // Proactive refill: when queue is running low, fetch more FM songs
          this.refillFm().catch(err => this.logger.error({ err }, "Proactive FM refill failed"));
        }
      } else {
        // Queue exhausted — in FM Random mode, refill and continue
        if (this.isFmMode) {
          await this.refillFm();
          for (let i = 0; i <= effectiveRetries && this.connected; i++) {
            const refillNext = this.queue.next();
            if (!refillNext) break;
            if (await this.resolveAndPlay(refillNext, onFailure)) {
              started = true;
              break;
            }
          }
          if (!started) {
            this.player.stop();
            this.profileManager.onSongChange(null).catch(() => {});
          } else if (this.queue.unplayedCount() <= 3) {
            this.refillFm().catch((err) => this.logger.error({ err }, "Proactive FM refill failed"));
          }
        } else {
          // Queue exhausted on a non-FM source (skip-past-end or natural
          // last-track end via trackEnded→playNext). If the ending track was
          // served by the Spotify sidecar, tear it down like cmdStop —
          // otherwise the go-librespot Connect device stays active with the
          // track loaded (decoding into a detached/backpressured stream) and
          // currentSourceIsSpotify stays stale (corner-case R3-6).
          if (this.currentSourceIsSpotify) {
            this.spotifyController.stop();
            this.currentSourceIsSpotify = false;
          }
          this.finishCurrentPlayingTrack?.(false);
          this.currentPlayingTrack = null;
          this.player.stop();
          this.profileManager.onSongChange(null).catch(() => {});
        }
      }
      this.emit("stateChange");
      return started;
    } finally {
      // Reference-aware sweep: a finished local song that still sits in the
      // queue (sequential history, loop/repeat, or queued on another bot) is
      // preserved; only uploads no longer referenced anywhere are deleted.
      this.sweepLocalAudio("playback_finished");
      this.isAdvancing = false;
    }
  }

  /**
   * Finalize and scrobble playback history for the current track.
   * - isNaturalEnd = true: song completed naturally (trackEnd event).
   * - isNaturalEnd = false: song was stopped or switched (skip / stop / new track).
   */
  finishCurrentPlayingTrack(isNaturalEnd = false): void {
    if (!this.currentPlayingTrack || this.currentPlayingTrack.reported) {
      return;
    }
    const track = this.currentPlayingTrack;
    track.reported = true;
    const elapsed = this.player.getElapsed();
    const duration = this.effectiveDuration ?? track.song.duration;
    const playedSec = isNaturalEnd ? (elapsed || duration) : elapsed;
    this.reportTrackPlayback(track.song, playedSec);
  }

  private reportTrackPlayback(song: QueuedSong, playedSeconds: number): void {
    if (song.platform !== "netease" && song.platform !== "bilibili") {
      return;
    }
    const playedSec = Math.floor(playedSeconds);
    if (playedSec < 1) {
      return;
    }

    const userId =
      song.requestedById ||
      (song.requestedBy ? this.database.findUserIdByUsername(song.requestedBy) : null);
    if (!userId) {
      return;
    }

    const entry = this.database.getUserCookieEntry(userId, song.platform);
    if (!entry || !entry.cookie || !entry.recordHistory) {
      return;
    }

    const provider = this.getProviderFor(song.platform);
    if (!provider.scrobble) {
      return;
    }

    provider.scrobble(song.id, playedSec, entry.cookie).catch((err) => {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err), songId: song.id, platform: song.platform },
        "Failed to report playback history",
      );
    });
  }

  private extractId(input: string): string {
    const match = input.match(/[?&]id=(\d+)/);
    if (match) return match[1];
    const pathMatch = input.match(/\/(\d+)/);
    if (pathMatch) return pathMatch[1];
    return input;
  }

  /** Direct collection ids: numeric (NetEase/QQ) or Jellyfin GUID ItemIds
   *  (32 hex chars, optionally dashed) — never treat those as name searches. */
  private looksLikeCollectionId(raw: string): boolean {
    const t = raw.trim();
    return (
      /^\d+$/.test(t) ||
      /^[0-9a-fA-F]{32}$/.test(t) ||
      /^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/.test(t)
    );
  }

  /** Serialize queue-mutation + play sequences so concurrent requests can't
   *  interleave (audible track must match queue.currentIndex). */
  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.playGate.then(fn, fn);
    this.playGate = next.catch(() => {});
    return next;
  }

  getStatus(): BotStatus {
    const playerState = this.player.getState();
    const recovery = this.streamRecovery;
    const recoveryPaused = playerState === "idle" && recovery?.pauseRequested &&
      recovery.song === this.queue.current() && recovery.generation === this.lifecycleGeneration &&
      recovery.session === this.player.getPlaybackSessionId();
    return {
      id: this.id,
      name: this.name,
      connected: this.connected,
      playing: playerState === "playing",
      paused: playerState === "paused" || !!recoveryPaused,
      currentSong: this.queue.current(),
      queueSize: this.queue.size(),
      volume: this.player.getVolume(),
      playMode: this.queue.getMode(),
      elapsed: this.player.getElapsed(),
      effectiveDuration: this.effectiveDuration,
    };
  }

  getQueue(): QueuedSong[] {
    return this.queue.list();
  }

  getPlayer(): AudioPlayer {
    return this.player;
  }

  /** The per-bot Spotify sidecar controller. Exposed like getPlayer()/
   *  getQueueManager() so the shared, process-wide OAuth threaded in at
   *  construction (C3.1) is observable to callers/tests via getOAuth(). */
  getSpotifyController(): SpotifyController {
    return this.spotifyController;
  }

  /**
   * Route a seek to the Spotify sidecar for a spotify track (its PCM stream is
   * external — AudioPlayer.seek would respawn ffmpeg on the `spotify:` sentinel
   * and collide with the running stream), otherwise to the URL player.
   */
  seek(seconds: number): void {
    if (this.queue.current()?.platform === "spotify") {
      // The web route + AudioPlayer.seek are seconds-based, but
      // SpotifyController.seek expects milliseconds — convert here.
      this.spotifyController.seek(seconds * 1000).catch((err) =>
        this.logger.warn({ err }, "Spotify seek failed"));
      return;
    }
    this.player.seek(seconds);
  }

  getQueueManager(): PlayQueue {
    return this.queue;
  }

  isConnected(): boolean {
    return this.connected;
  }

  getProfileManager(): BotProfileManager {
    return this.profileManager;
  }

  getIdentityExport(): string | undefined {
    return this.tsClient.getIdentityExport();
  }
}

import { Router } from "express";
import type { ParamsDictionary } from "express-serve-static-core";
import type { MusicProvider } from "../../music/provider.js";
import type { QQMusicProvider } from "../../music/qq.js";
import { YouTubeProvider } from "../../music/youtube.js";
import type { CookieStore } from "../../music/auth.js";
import type { Logger } from "../../logger.js";
import type { AppleMusicConfig, BotConfig, JellyfinConfig } from "../../data/config.js";
import { isProviderEnabled, mergeSubsonicConfig } from "../../data/config.js";
import type { AppleMusicTestResult } from "../../music/applemusic/types.js";
import { maskProxyUrl } from "../../music/applemusic/http.js";
import type { SubsonicProvider } from "../../music/subsonic.js";
import { requirePermission } from "../middleware/requirePermission.js";
import { requireNotGuest } from "../middleware/requireNotGuest.js";

export function createAuthRouter(
  neteaseProvider: MusicProvider,
  qqProvider: MusicProvider & Partial<Pick<QQMusicProvider, "managedSession">>,
  bilibiliProvider: MusicProvider,
  logger: Logger,
  cookieStore?: CookieStore,
  kugouProvider?: MusicProvider,
  spotifyProvider?: MusicProvider,
  jellyfinProvider?: MusicProvider,
  config?: BotConfig,
  appleMusicService?: {
    testConnection: (
      candidate?: Partial<AppleMusicConfig> & { clearMediaUserToken?: boolean },
    ) => Promise<AppleMusicTestResult>;
  },
  subsonicProvider?: Pick<SubsonicProvider, "getAuthStatus" | "testConnection">,
): Router {
  const router = Router();
  const qqSession = qqProvider.managedSession;
  // YouTube is auth-less; we only use this instance so /auth/status can
  // report whether yt-dlp is actually installed (loggedIn=false otherwise).
  const youtubeProvider: MusicProvider = new YouTubeProvider();

  function getProvider(platform?: string): MusicProvider {
    if (platform === "bilibili") return bilibiliProvider;
    if (platform === "youtube") return youtubeProvider;
    if (platform === "kugou" && kugouProvider) return kugouProvider;
    if (platform === "spotify" && spotifyProvider) return spotifyProvider;
    if (platform === "jellyfin" && jellyfinProvider) return jellyfinProvider;
    return platform === "qq" ? qqProvider : neteaseProvider;
  }

  router.get("/status", requireNotGuest, async (req, res) => {
    try {
      const platform = req.query.platform as string;
      if (platform === "subsonic") {
        const status = subsonicProvider && config && isProviderEnabled(config, platform)
          ? await subsonicProvider.getAuthStatus()
          : { loggedIn: false };
        res.json({ platform, ...status });
        return;
      }
      const provider = getProvider(platform);
      const status = await provider.getAuthStatus();
      logger.debug({ platform, loggedIn: status.loggedIn }, "Auth status check");
      const renewal = platform === "qq" ? qqSession?.getStatus() : undefined;
      res.json({ platform: provider.platform, ...status, ...renewal });
    } catch (err) {
      logger.error({ err }, "Auth status check failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post("/qrcode", requirePermission("platform.auth"), async (req, res) => {
    try {
      const { platform } = req.body;
      if (platform === "subsonic") {
        res.status(400).json({ error: "请在设置中配置 Subsonic 连接" });
        return;
      }
      const provider = getProvider(platform);
      const qr = await provider.getQrCode();
      logger.info({ platform }, "QR code generated");
      res.json(qr);
    } catch (err) {
      logger.error({ err }, "QR code generation failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  const requirePlatformAuth = requirePermission<ParamsDictionary>("platform.auth");
  router.get("/qrcode/status", requireNotGuest, (req, res, next) => {
    if (qqSession && req.query.platform === "qq") requirePlatformAuth(req, res, next);
    else next();
  }, async (req, res) => {
    try {
      const { key, platform } = req.query;
      if (platform === "subsonic") {
        res.json({ status: "expired" });
        return;
      }
      if (!key) {
        res.status(400).json({ error: "key is required" });
        return;
      }
      const provider = getProvider(platform as string);
      const status = await provider.checkQrCodeStatus(key as string);
      logger.info({ platform, status }, "QR status check");

      // When confirmed, persist cookie
      if (status === "confirmed" && !(platform === "qq" && qqSession)) {
        const cookie = provider.getCookie();
        const plat = (platform as string) === "bilibili" ? "bilibili" as const
          : (platform as string) === "kugou" ? "kugou" as const
          : (platform as string) === "qq" ? "qq" as const : "netease" as const;
        if (cookie && cookieStore) {
          cookieStore.save(plat, cookie);
          logger.info({ platform: plat }, "Cookie persisted to disk");
        }
      }

      res.json({ status });
    } catch (err) {
      logger.error({ err }, "QR status check failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post("/qq/refresh", requirePlatformAuth, async (_req, res) => {
    if (!qqSession) {
      res.status(404).json({ outcome: "disabled" });
      return;
    }
    const outcome = await qqSession.refresh();
    const status = outcome === "refreshed" ? 200
      : outcome === "cooldown" || outcome === "rate_limited" ? 429
      : outcome === "reauth_required" || outcome === "superseded" ? 409
      : outcome === "persist_failed" ? 503 : 502;
    res.status(status).json({ outcome, ...qqSession.getStatus() });
  });

  // Jellyfin has no QR/cookie flow — the connection is admin-configured. This
  // round-trips /System/Info so Settings can verify form values BEFORE saving.
  // Empty/missing credential fields fall back to the stored config, so a
  // masked (not re-entered) password still tests the live setup.
  router.post("/jellyfin/test", requirePermission("platform.auth"), async (req, res) => {
    const testable = jellyfinProvider as
      | (MusicProvider & {
          testConnection?: (
            candidate?: JellyfinConfig,
          ) => Promise<{ ok: boolean; serverName?: string; version?: string; error?: string }>;
        })
      | undefined;
    if (!testable?.testConnection) {
      res.status(501).json({ error: "Jellyfin provider not available" });
      return;
    }
    try {
      const body = (req.body ?? {}) as Partial<JellyfinConfig>;
      const stored = config?.jellyfin;
      const str = (v: unknown, fallback: string) =>
        typeof v === "string" && v.trim() !== "" ? v.trim() : fallback;
      const candidate: JellyfinConfig = {
        serverUrl: str(body.serverUrl, stored?.serverUrl ?? ""),
        authMode:
          body.authMode === "apikey" || body.authMode === "userpass"
            ? body.authMode
            : stored?.authMode ?? "userpass",
        username: str(body.username, stored?.username ?? ""),
        password: str(body.password, stored?.password ?? ""),
        apiKey: str(body.apiKey, stored?.apiKey ?? ""),
        userId: str(body.userId, stored?.userId ?? ""),
      };
      res.json(await testable.testConnection(candidate));
    } catch (err) {
      logger.error({ err }, "Jellyfin test connection failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post("/applemusic/test", requirePermission("platform.auth"), async (req, res) => {
    if (!appleMusicService) {
      res.status(501).json({ error: "Apple Music service not available" });
      return;
    }
    try {
      const body = (req.body ?? {}) as Partial<AppleMusicConfig> & {
        clearMediaUserToken?: boolean;
      };
      const storedProxy = config?.appleMusic?.proxyUrl ?? "";
      let proxyUrl: string | undefined;
      if (typeof body.proxyUrl === "string") {
        const trimmed = body.proxyUrl.trim();
        if (storedProxy && trimmed === maskProxyUrl(storedProxy)) {
          proxyUrl = storedProxy;
        } else {
          proxyUrl = trimmed;
        }
      }
      const result = await appleMusicService.testConnection({
        ...(proxyUrl !== undefined ? { proxyUrl } : {}),
        ...(typeof body.mediaUserToken === "string" && body.mediaUserToken.trim()
          ? { mediaUserToken: body.mediaUserToken.trim() }
          : {}),
        clearMediaUserToken: body.clearMediaUserToken === true,
      });
      res.json(result);
    } catch (err) {
      logger.error({ err }, "Apple Music test connection failed");
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post("/subsonic/test", requirePermission("bot.manage"), async (req, res) => {
    if (!subsonicProvider || !config) {
      res.status(501).json({ error: "Subsonic 音源未配置" });
      return;
    }
    const candidate = mergeSubsonicConfig(config.subsonic, req.body ?? {});
    res.json(await subsonicProvider.testConnection(candidate));
  });

  router.post("/sms/send", requirePermission("platform.auth"), async (req, res) => {
    try {
      const { phone } = req.body;
      if (!phone) {
        res.status(400).json({ error: "phone is required" });
        return;
      }
      if (!neteaseProvider.sendSmsCode) {
        res
          .status(400)
          .json({ error: "SMS login not supported for this platform" });
        return;
      }
      const success = await neteaseProvider.sendSmsCode(phone);
      res.json({ success });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post("/sms/verify", requirePermission("platform.auth"), async (req, res) => {
    try {
      const { phone, code } = req.body;
      if (!phone || !code) {
        res.status(400).json({ error: "phone and code are required" });
        return;
      }
      if (!neteaseProvider.loginWithSms) {
        res.status(400).json({ error: "SMS login not supported" });
        return;
      }
      const success = await neteaseProvider.loginWithSms(phone, code);
      if (success && cookieStore) {
        cookieStore.save("netease", neteaseProvider.getCookie());
      }
      res.json({ success });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  router.post("/cookie", requirePermission("platform.auth"), (req, res) => {
    const { platform, cookie } = req.body;
    // YouTube has no cookie concept — reject instead of falling through and
    // clobbering the NetEase cookie entry.
    if (platform === "youtube") {
      res
        .status(400)
        .json({ error: "YouTube does not use cookies (uses yt-dlp binary)" });
      return;
    }
    // Jellyfin auth is server-configured (Settings → connection card), not
    // cookie-based; falling through would clobber the NetEase cookie entry.
    if (platform === "jellyfin" || platform === "subsonic") {
      res
        .status(400)
        .json({ error: platform === "jellyfin"
          ? "Jellyfin 通过 Settings 配置连接，不支持手动 Cookie"
          : "请在设置中配置 Subsonic 连接" });
      return;
    }
    const provider = getProvider(platform);
    const plat = platform === "bilibili" ? "bilibili" as const
      : platform === "kugou" ? "kugou" as const
      : platform === "qq" ? "qq" as const : "netease" as const;

    if (!cookie || (typeof cookie === "string" && !cookie.trim())) {
      provider.setCookie("");
      if (cookieStore) {
        cookieStore.delete(plat);
      }
      logger.info({ platform: plat }, "Platform cookie cleared");
      res.json({ success: true, cleared: true });
      return;
    }

    let raw = typeof cookie === "string" ? cookie.trim() : "";
    if (/^cookie:\s*/i.test(raw)) {
      raw = raw.replace(/^cookie:\s*/i, "").trim();
    }
    if (platform === "qq") {
      try {
        if (!qqSession) cookieStore?.save("qq", raw);
        provider.setCookie(raw);
        res.json({ success: true });
      } catch {
        logger.warn("Could not save imported QQ cookie");
        res.status(503).json({ error: "Could not save QQ cookie" });
      }
      return;
    }
    provider.setCookie(raw);
    if (cookieStore) {
      cookieStore.save(plat, raw);
    }
    res.json({ success: true });
  });

  function handleClearCookie(platform: string | undefined, res: any) {
    if (!platform) {
      res.status(400).json({ error: "platform is required" });
      return;
    }
    if (platform === "youtube" || platform === "jellyfin") {
      res.status(400).json({ error: `Platform ${platform} does not support cookie auth` });
      return;
    }
    const provider = getProvider(platform);
    provider.setCookie("");
    const plat = platform === "bilibili" ? "bilibili" as const
      : platform === "kugou" ? "kugou" as const
      : platform === "qq" ? "qq" as const : "netease" as const;
    if (cookieStore) {
      cookieStore.delete(plat);
    }
    logger.info({ platform: plat }, "Platform cookie cleared");
    res.json({ success: true, cleared: true });
  }

  router.delete("/cookie", requirePermission("platform.auth"), (req, res) => {
    const platform = (req.body?.platform || req.query?.platform) as string | undefined;
    handleClearCookie(platform, res);
  });

  router.delete("/cookie/:platform", requirePermission("platform.auth"), (req, res) => {
    handleClearCookie(req.params.platform, res);
  });

  return router;
}

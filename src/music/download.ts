import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { createReadStream, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import axios from "axios";
import type { Request, Response } from "express";
import { cleanupTempDir, shouldUsePowerShellDownload } from "../audio/player.js";
import type { MusicDownloadConfig } from "../data/config.js";
import type { Logger } from "../logger.js";

export const DOWNLOADABLE_PLATFORMS = ["netease", "qq", "kugou"] as const;
export type DownloadablePlatform = (typeof DOWNLOADABLE_PLATFORMS)[number];

export const DOWNLOAD_QUALITY_LEVELS = [
  "standard",
  "higher",
  "exhigh",
  "lossless",
  "hires",
  "jymaster",
] as const;
export type DownloadQualityLevel = (typeof DOWNLOAD_QUALITY_LEVELS)[number];

const DOWNLOADABLE_PLATFORM_SET = new Set<string>(DOWNLOADABLE_PLATFORMS);
const DOWNLOAD_QUALITY_SET = new Set<string>(DOWNLOAD_QUALITY_LEVELS);

const KNOWN_AUDIO_EXTENSIONS = new Set([
  ".flac",
  ".mp3",
  ".m4a",
  ".ogg",
  ".aac",
  ".wav",
  ".opus",
  ".webm",
  ".ape",
]);

const MIME_TO_EXT: Record<string, string> = {
  "audio/flac": ".flac",
  "audio/x-flac": ".flac",
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/m4a": ".m4a",
  "audio/ogg": ".ogg",
  "application/ogg": ".ogg",
  "audio/aac": ".aac",
  "audio/x-aac": ".aac",
  "audio/aacp": ".aac",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/wave": ".wav",
  "audio/opus": ".opus",
  "audio/webm": ".webm",
  "audio/x-ape": ".ape",
  "audio/ape": ".ape",
};

const EXT_TO_MIME: Record<string, string> = {
  ".flac": "audio/flac",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".aac": "audio/aac",
  ".wav": "audio/wav",
  ".opus": "audio/opus",
  ".webm": "audio/webm",
  ".ape": "audio/x-ape",
};

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

export function isDownloadablePlatform(platform: string): platform is DownloadablePlatform {
  return DOWNLOADABLE_PLATFORM_SET.has(platform);
}

export function isValidDownloadQuality(quality: string): boolean {
  return DOWNLOAD_QUALITY_SET.has(quality);
}

export function sanitizeFilenameSegment(input: string): string {
  if (!input) return "";
  return input
    .replace(/[\x00-\x1F\x7F]/g, "")
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "");
}

export function detectAudioExtension(url: string, contentType?: string): string {
  try {
    const pathname = new URL(url).pathname;
    const ext = path.posix.extname(pathname).toLowerCase();
    if (KNOWN_AUDIO_EXTENSIONS.has(ext)) {
      return ext;
    }
  } catch {
    // Ignore malformed URLs and fall back to Content-Type / default.
  }

  if (contentType) {
    const normalizedMime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    const mapped = MIME_TO_EXT[normalizedMime];
    if (mapped) return mapped;
  }

  return ".mp3";
}

export function mimeTypeForExtension(ext: string): string {
  const normalized = ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
  return EXT_TO_MIME[normalized] ?? "application/octet-stream";
}

export function buildDownloadFilename(artist: string, name: string, ext: string): string {
  const rawExt = ext.trim().toLowerCase();
  const normalizedExt = !rawExt || rawExt === "." ? ".mp3" : rawExt.startsWith(".") ? rawExt : `.${rawExt}`;
  const safeArtist = sanitizeFilenameSegment(artist);
  const safeName = sanitizeFilenameSegment(name);

  let stem: string;
  if (safeArtist && safeName) {
    stem = `${safeArtist} - ${safeName}`;
  } else if (safeName) {
    stem = safeName;
  } else if (safeArtist) {
    stem = safeArtist;
  } else {
    stem = "music";
  }

  // Cap stem length in Unicode code points so surrogate pairs are never split,
  // while preserving the file extension intact.
  const chars = Array.from(stem);
  if (chars.length > 180) {
    stem = chars.slice(0, 180).join("").replace(/^[.\s]+|[.\s-]+$/g, "") || "music";
  }

  return `${stem}${normalizedExt}`;
}

export function buildContentDisposition(filename: string): string {
  const dotIdx = filename.lastIndexOf(".");
  const ext = dotIdx > 0 ? filename.slice(dotIdx) : "";
  const asciiRaw = filename.replace(/[^\x20-\x7E]|["\\;]/g, "_");
  const asciiStem = dotIdx > 0 ? asciiRaw.slice(0, dotIdx) : asciiRaw;
  const asciiFallback = /^[_\s.-]*$/.test(asciiStem) ? `download${ext}` : asciiRaw;
  const rfc5987 = encodeURIComponent(filename).replace(
    /['()*!]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${rfc5987}`;
}

export function isAllowedHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function buildUpstreamHeaders(
  url: string,
  platform: DownloadablePlatform,
): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": BROWSER_UA,
  };

  let hostname = "";
  try {
    hostname = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    // Ignore malformed URLs.
  }

  const isNeteaseHost =
    hostname === "music.126.net" ||
    hostname.endsWith(".music.126.net") ||
    hostname === "music.163.com" ||
    hostname.endsWith(".music.163.com");
  const isQqHost =
    hostname === "qq.com" ||
    hostname.endsWith(".qq.com") ||
    hostname === "qqmusic.qq.com" ||
    hostname.endsWith(".qqmusic.qq.com");

  if (platform === "netease" || isNeteaseHost) {
    headers.Referer = "https://music.163.com/";
  } else if (platform === "qq" || isQqHost) {
    headers.Referer = "https://y.qq.com/";
  }

  return headers;
}

export function createThrottleTransform(rateLimitKbps: number): Transform | null {
  if (!Number.isFinite(rateLimitKbps) || rateLimitKbps <= 0) {
    return null;
  }

  const bytesPerSec = rateLimitKbps * 1024;
  const sliceSize = Math.max(1024, Math.min(16384, Math.floor(bytesPerSec / 10)));
  let nextDue = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let isDestroyed = false;

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (isDestroyed) {
        callback();
        return;
      }

      if (chunk.length === 0) {
        callback();
        return;
      }

      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let offset = 0;

      const sendNextSlice = () => {
        if (isDestroyed) return;
        if (offset >= buf.length) {
          callback();
          return;
        }

        const end = Math.min(offset + sliceSize, buf.length);
        const slice = buf.subarray(offset, end);
        offset = end;

        const now = Date.now();
        if (nextDue === 0 || now - nextDue > 500) {
          nextDue = now;
        }
        nextDue += (slice.length / bytesPerSec) * 1000;
        const delayMs = nextDue - now;

        const emitSlice = () => {
          timer = null;
          if (isDestroyed) return;
          this.push(slice);
          sendNextSlice();
        };

        if (delayMs > 1) {
          timer = setTimeout(emitSlice, Math.round(delayMs));
          if (typeof timer.unref === "function") timer.unref();
        } else {
          emitSlice();
        }
      };

      sendNextSlice();
    },

    destroy(err, callback) {
      isDestroyed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      callback(err);
    },
  });
}

export interface PreparedDownload {
  token: string;
  userId: string;
  platform: DownloadablePlatform;
  songId: string;
  quality: string;
  url: string;
  name: string;
  artist: string;
  ext: string;
  filename: string;
  expiresAt: number;
}

export class DownloadManager {
  private activeCount = 0;
  private readonly tickets = new Map<string, PreparedDownload>();

  constructor(
    private readonly getConfig: () => MusicDownloadConfig,
    private readonly ticketTtlMs = 30_000,
    private readonly maxTickets = 200,
  ) {}

  getActiveCount(): number {
    return this.activeCount;
  }

  getMaxConcurrent(): number {
    const raw = this.getConfig()?.maxConcurrent;
    if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) {
      return raw;
    }
    return 2;
  }

  isFull(): boolean {
    return this.activeCount >= this.getMaxConcurrent();
  }

  tryAcquire(): (() => void) | null {
    if (this.isFull()) return null;
    this.activeCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeCount = Math.max(0, this.activeCount - 1);
    };
  }

  createTicket(input: Omit<PreparedDownload, "token" | "expiresAt">): PreparedDownload {
    const now = Date.now();
    for (const [k, v] of this.tickets) {
      if (v.expiresAt <= now) {
        this.tickets.delete(k);
      }
    }
    while (this.tickets.size >= this.maxTickets) {
      const oldest = this.tickets.keys().next().value;
      if (!oldest) break;
      this.tickets.delete(oldest);
    }

    const token = crypto.randomBytes(24).toString("base64url");
    const ticket: PreparedDownload = {
      ...input,
      token,
      expiresAt: now + this.ticketTtlMs,
    };
    this.tickets.set(token, ticket);
    return ticket;
  }

  consumeTicket(token: string, userId: string): PreparedDownload | null {
    const ticket = this.tickets.get(token);
    if (!ticket) return null;
    if (ticket.expiresAt <= Date.now()) {
      this.tickets.delete(token);
      return null;
    }
    if (ticket.userId !== userId) {
      return null;
    }
    this.tickets.delete(token);
    return ticket;
  }
}

export interface UpstreamStreamResult {
  stream: Readable;
  contentType?: string;
  contentLength?: number;
  cleanup?: () => void;
}

export interface StreamUpstreamOptions {
  url: string;
  platform: DownloadablePlatform;
  artist: string;
  name: string;
  rateLimitKbps: number;
  req: Request;
  res: Response;
  logger: Logger;
  fetchStream?: (
    url: string,
    headers: Record<string, string>,
    signal: AbortSignal,
  ) => Promise<UpstreamStreamResult>;
}

async function downloadViaPowerShellToStream(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<UpstreamStreamResult> {
  const tempDir = mkdtempSync(path.join(tmpdir(), "tsbot-dl-"));
  const tempFile = path.join(tempDir, "song.audio");

  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "$wc = New-Object System.Net.WebClient",
    "$wc.Headers.Add('User-Agent', $env:DL_UA)",
    "$wc.Headers.Add('Referer', $env:DL_REFERER)",
    "$wc.DownloadFile($env:DL_URL, $env:DL_OUT)",
  ].join("; ");

  try {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("Download aborted"));
        return;
      }

      const ps = spawn(
        "powershell",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript],
        {
          env: {
            ...process.env,
            DL_URL: url,
            DL_OUT: tempFile,
            DL_UA: headers["User-Agent"] ?? BROWSER_UA,
            DL_REFERER: headers.Referer ?? "https://music.163.com/",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve();
      };

      const onAbort = () => {
        try {
          ps.kill("SIGKILL");
        } catch {
          // best-effort
        }
        finish(new Error("Download aborted"));
      };

      signal.addEventListener("abort", onAbort, { once: true });

      ps.on("error", (err) => finish(err));
      ps.on("exit", (code) => {
        if (code === 0) finish();
        else finish(new Error(`PowerShell download exited ${code}`));
      });
    });

    const stream = createReadStream(tempFile);
    return {
      stream,
      cleanup: () => cleanupTempDir(tempDir),
    };
  } catch (err) {
    cleanupTempDir(tempDir);
    throw err;
  }
}

async function defaultFetchUpstreamStream(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<UpstreamStreamResult> {
  if (shouldUsePowerShellDownload(url)) {
    return downloadViaPowerShellToStream(url, headers, signal);
  }

  const response = await axios.get<Readable>(url, {
    responseType: "stream",
    headers,
    timeout: 30_000,
    maxRedirects: 5,
    signal,
  });

  const contentType =
    typeof response.headers["content-type"] === "string"
      ? response.headers["content-type"]
      : undefined;
  const rawLen = Number(response.headers["content-length"]);
  const contentLength =
    Number.isInteger(rawLen) && rawLen > 0 ? rawLen : undefined;

  return {
    stream: response.data,
    contentType,
    contentLength,
  };
}

export async function streamUpstreamAudio(options: StreamUpstreamOptions): Promise<void> {
  const { url, platform, artist, name, rateLimitKbps, req, res, logger } = options;
  const fetchFn = options.fetchStream ?? defaultFetchUpstreamStream;
  const headers = buildUpstreamHeaders(url, platform);
  const abortController = new AbortController();

  let upstream: UpstreamStreamResult | null = null;
  let throttle: Transform | null = null;

  const onDisconnect = () => {
    if (!res.writableFinished) {
      abortController.abort();
      upstream?.stream.destroy();
      throttle?.destroy();
    }
  };

  req.on("aborted", onDisconnect);
  res.on("close", onDisconnect);

  try {
    upstream = await fetchFn(url, headers, abortController.signal);

    if (abortController.signal.aborted || res.destroyed) {
      upstream.stream.destroy();
      return;
    }

    const ext = detectAudioExtension(url, upstream.contentType);
    const filename = buildDownloadFilename(artist, name, ext);
    const rawMime = upstream.contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
    const contentType =
      rawMime && rawMime !== "application/octet-stream"
        ? rawMime
        : mimeTypeForExtension(ext);

    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Disposition", buildContentDisposition(filename));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    if (upstream.contentLength !== undefined) {
      res.setHeader("Content-Length", String(upstream.contentLength));
    }

    throttle = createThrottleTransform(rateLimitKbps);
    if (throttle) {
      await pipeline(upstream.stream, throttle, res);
    } else {
      await pipeline(upstream.stream, res);
    }
  } catch (err) {
    if (abortController.signal.aborted || (err as { name?: string })?.name === "CanceledError") {
      logger.debug({ platform, name }, "Music download aborted by client");
      return;
    }

    logger.warn({ err, platform, name }, "Upstream audio download failed");
    if (!res.headersSent && !res.destroyed) {
      res.removeHeader("Content-Type");
      res.removeHeader("Content-Disposition");
      res.removeHeader("Content-Length");
      res.status(502).json({ error: "无法从上游拉取音频流，请稍后重试" });
    }
  } finally {
    req.off("aborted", onDisconnect);
    res.off("close", onDisconnect);
    upstream?.cleanup?.();
  }
}

import http from "node:http";
import { Readable } from "node:stream";
import express from "express";
import pino from "pino";
import request from "supertest";
import { describe, it, expect, vi, afterEach } from "vitest";
import {
  buildContentDisposition,
  buildDownloadFilename,
  buildUpstreamHeaders,
  createThrottleTransform,
  detectAudioExtension,
  DownloadManager,
  isAllowedHttpUrl,
  isDownloadablePlatform,
  isValidDownloadQuality,
  sanitizeFilenameSegment,
  streamUpstreamAudio,
} from "./download.js";

describe("download helpers", () => {
  it("validates downloadable platforms and quality tiers", () => {
    expect(isDownloadablePlatform("netease")).toBe(true);
    expect(isDownloadablePlatform("qq")).toBe(true);
    expect(isDownloadablePlatform("kugou")).toBe(true);
    for (const p of ["bilibili", "youtube", "jellyfin", "local", "spotify", ""]) {
      expect(isDownloadablePlatform(p)).toBe(false);
    }

    for (const q of ["standard", "higher", "exhigh", "lossless", "hires", "jymaster"]) {
      expect(isValidDownloadQuality(q)).toBe(true);
    }
    expect(isValidDownloadQuality("invalid")).toBe(false);
  });

  it("sanitizes illegal filename characters and builds artist - title filenames", () => {
    expect(sanitizeFilenameSegment('  周杰伦: <Test>/\\*?"|  ')).toBe("周杰伦_ _Test_______");
    expect(sanitizeFilenameSegment("..hidden..")).toBe("hidden");

    expect(buildDownloadFilename("周杰伦", "晴天", ".flac")).toBe("周杰伦 - 晴天.flac");
    expect(buildDownloadFilename("", "纯音乐", ".mp3")).toBe("纯音乐.mp3");
    expect(buildDownloadFilename("   ", "   ", ".m4a")).toBe("music.m4a");
  });

  it("truncates overly long stems without dropping extension or splitting surrogate pairs", () => {
    const longName = "🎵".repeat(200);
    const filename = buildDownloadFilename("Artist", longName, ".flac");
    expect(filename.endsWith(".flac")).toBe(true);
    const stem = filename.slice(0, -".flac".length);
    expect(Array.from(stem).length).toBeLessThanOrEqual(180);
    // Ensure no unpaired surrogate halves were produced.
    expect(() => encodeURIComponent(filename)).not.toThrow();
  });

  it("builds RFC 5987 Content-Disposition headers with ASCII fallback", () => {
    const header = buildContentDisposition("周杰伦 - 晴天 (Live).flac");
    expect(header).toContain('attachment; filename="');
    expect(header).toContain('filename*=UTF-8\'\'');
    expect(header).toContain(encodeURIComponent("周杰伦 - 晴天 (Live).flac").replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`));

    const allCjk = buildContentDisposition("周杰伦 - 晴天.flac");
    expect(allCjk).toContain('filename="download.flac"');

    const ascii = buildContentDisposition("Artist - Track.mp3");
    expect(ascii).toContain('filename="Artist - Track.mp3"');
  });

  it("detects extension from URL pathname first and Content-Type second", () => {
    expect(detectAudioExtension("https://cdn.example.com/a/b/song.flac?auth=123")).toBe(".flac");
    expect(detectAudioExtension("https://cdn.example.com/stream.m4a?guid=1", "audio/mpeg")).toBe(".m4a");
    expect(detectAudioExtension("https://cdn.example.com/stream?id=1", "audio/flac; charset=utf-8")).toBe(".flac");
    expect(detectAudioExtension("https://cdn.example.com/stream?id=1", "audio/mp4")).toBe(".m4a");
    expect(detectAudioExtension("https://cdn.example.com/stream?id=1", "audio/ogg")).toBe(".ogg");
    expect(detectAudioExtension("https://cdn.example.com/stream?id=1", "application/octet-stream")).toBe(".mp3");
  });

  it("allows only http and https upstream URLs", () => {
    expect(isAllowedHttpUrl("https://music.126.net/a.mp3")).toBe(true);
    expect(isAllowedHttpUrl("http://127.0.0.1:8080/a.flac")).toBe(true);
    expect(isAllowedHttpUrl("file:///etc/passwd")).toBe(false);
    expect(isAllowedHttpUrl("ftp://example.com/a.mp3")).toBe(false);
    expect(isAllowedHttpUrl("not-a-url")).toBe(false);
  });

  it("builds platform-appropriate upstream headers", () => {
    const ne = buildUpstreamHeaders("https://m7.music.126.net/song.mp3", "netease");
    expect(ne.Referer).toBe("https://music.163.com/");
    expect(ne["User-Agent"]).toBeTruthy();

    const qq = buildUpstreamHeaders("https://dl.stream.qqmusic.qq.com/song.m4a", "qq");
    expect(qq.Referer).toBe("https://y.qq.com/");

    const kg = buildUpstreamHeaders("https://fs.w.kugou.com/song.mp3", "kugou");
    expect(kg.Referer).toBeUndefined();
    expect(kg["User-Agent"]).toBeTruthy();
  });
});

describe("DownloadManager", () => {
  it("enforces dynamic concurrency cap and idempotent release", () => {
    let maxConcurrent = 2;
    const dm = new DownloadManager(() => ({ enabled: true, maxConcurrent, rateLimitKbps: 0 }));

    const r1 = dm.tryAcquire();
    const r2 = dm.tryAcquire();
    expect(r1).toBeTypeOf("function");
    expect(r2).toBeTypeOf("function");
    expect(dm.isFull()).toBe(true);
    expect(dm.tryAcquire()).toBeNull();

    // Idempotent release: calling r1 twice only decrements once.
    r1!();
    r1!();
    expect(dm.getActiveCount()).toBe(1);
    expect(dm.isFull()).toBe(false);

    // Dynamic config update takes effect immediately.
    maxConcurrent = 1;
    expect(dm.isFull()).toBe(true);
    expect(dm.tryAcquire()).toBeNull();

    r2!();
    expect(dm.getActiveCount()).toBe(0);
    expect(dm.isFull()).toBe(false);
  });

  it("handles one-time user-bound tickets, cross-user rejection, and TTL expiry", () => {
    vi.useFakeTimers();
    try {
      const dm = new DownloadManager(() => ({ enabled: true, maxConcurrent: 2, rateLimitKbps: 0 }), 5000);
      const t1 = dm.createTicket({
        userId: "user-1",
        platform: "netease",
        songId: "123",
        quality: "lossless",
        url: "https://example.com/a.flac",
        name: "晴天",
        artist: "周杰伦",
        ext: ".flac",
        filename: "周杰伦 - 晴天.flac",
      });

      // Another user cannot consume user-1's ticket, and user-1's ticket remains intact.
      expect(dm.consumeTicket(t1.token, "user-2")).toBeNull();
      const consumed = dm.consumeTicket(t1.token, "user-1");
      expect(consumed?.songId).toBe("123");
      // Second consumption fails (one-time).
      expect(dm.consumeTicket(t1.token, "user-1")).toBeNull();

      // Expired ticket fails.
      const t2 = dm.createTicket({
        userId: "user-1",
        platform: "qq",
        songId: "456",
        quality: "exhigh",
        url: "https://example.com/b.mp3",
        name: "稻香",
        artist: "周杰伦",
        ext: ".mp3",
        filename: "周杰伦 - 稻香.mp3",
      });
      vi.advanceTimersByTime(5001);
      expect(dm.consumeTicket(t2.token, "user-1")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("createThrottleTransform", () => {
  it("returns null when rate limit is 0 or negative", () => {
    expect(createThrottleTransform(0)).toBeNull();
    expect(createThrottleTransform(-10)).toBeNull();
  });

  it("throttles throughput roughly near configured KB/s and cleans up timers on destroy", async () => {
    // 20 KB/s -> ~10 KB should take ~0.4-0.5s (1st slice emits near t=0..50ms)
    const throttle = createThrottleTransform(20)!;
    expect(throttle).not.toBeNull();

    const payload = Buffer.alloc(12 * 1024, 0x41);
    const start = Date.now();
    const received: Buffer[] = [];

    await new Promise<void>((resolve, reject) => {
      throttle.on("data", (chunk: Buffer) => received.push(chunk));
      throttle.on("end", () => resolve());
      throttle.on("error", reject);
      throttle.end(payload);
    });

    const elapsedMs = Date.now() - start;
    expect(Buffer.concat(received)).toEqual(payload);
    expect(elapsedMs).toBeGreaterThanOrEqual(350);

    // Verify destroy mid-stream resolves/cleans cleanly without error.
    const throttle2 = createThrottleTransform(10)!;
    const big = Buffer.alloc(50 * 1024, 0x42);
    throttle2.write(big);
    throttle2.destroy();
    expect(throttle2.destroyed).toBe(true);
  });
});

describe("streamUpstreamAudio", () => {
  let upstreamServer: http.Server | null = null;

  afterEach(async () => {
    if (upstreamServer) {
      await new Promise<void>((resolve) => upstreamServer!.close(() => resolve()));
      upstreamServer = null;
    }
  });

  it("proxies audio bytes from an HTTP upstream server with proper filename headers", async () => {
    const audioBytes = Buffer.from("fLaC-fake-audio-payload-1234567890");
    let capturedHeaders: http.IncomingHttpHeaders = {};

    upstreamServer = http.createServer((req, res) => {
      capturedHeaders = req.headers;
      res.writeHead(200, {
        "Content-Type": "audio/flac",
        "Content-Length": String(audioBytes.length),
      });
      res.end(audioBytes);
    });
    await new Promise<void>((resolve) => upstreamServer!.listen(0, "127.0.0.1", () => resolve()));
    const addr = upstreamServer.address() as { port: number };
    const upstreamUrl = `http://127.0.0.1:${addr.port}/track?id=1`;

    const app = express();
    const logger = pino({ level: "silent" });
    app.get("/proxy", async (req, res) => {
      await streamUpstreamAudio({
        url: upstreamUrl,
        platform: "netease",
        artist: "周杰伦",
        name: "晴天",
        rateLimitKbps: 0,
        req,
        res,
        logger,
      });
    });

    const res = await request(app)
      .get("/proxy")
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(audioBytes);
    expect(res.headers["content-type"]).toContain("audio/flac");
    expect(res.headers["content-disposition"]).toContain("UTF-8''");
    expect(res.headers["content-disposition"]).toContain(encodeURIComponent("周杰伦 - 晴天.flac"));
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(capturedHeaders.referer).toBe("https://music.163.com/");
  });

  it("returns 502 JSON when upstream stream fails before headers are sent", async () => {
    const app = express();
    const logger = pino({ level: "silent" });
    app.get("/proxy", async (req, res) => {
      await streamUpstreamAudio({
        url: "https://cdn.example.com/missing.mp3",
        platform: "qq",
        artist: "A",
        name: "B",
        rateLimitKbps: 0,
        req,
        res,
        logger,
        fetchStream: async () => {
          throw new Error("upstream 403");
        },
      });
    });

    const res = await request(app).get("/proxy");
    expect(res.status).toBe(502);
    expect(res.body.error).toBeTruthy();
  });

  it("triggers cleanup callback after streaming finishes", async () => {
    const cleanup = vi.fn();
    const app = express();
    const logger = pino({ level: "silent" });
    app.get("/proxy", async (req, res) => {
      await streamUpstreamAudio({
        url: "https://cdn.example.com/song.mp3",
        platform: "kugou",
        artist: "Singer",
        name: "Title",
        rateLimitKbps: 0,
        req,
        res,
        logger,
        fetchStream: async () => ({
          stream: Readable.from([Buffer.from("mp3data")]),
          contentType: "audio/mpeg",
          cleanup,
        }),
      });
    });

    const res = await request(app).get("/proxy");
    expect(res.status).toBe(200);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});

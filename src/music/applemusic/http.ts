import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import type { Duplex } from "node:stream";

/**
 * Validate and normalize an optional HTTP/HTTPS proxy URL.
 * Returns empty string for empty or invalid values.
 */
export function sanitizeProxyUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    if (!parsed.hostname) return "";
    return trimmed;
  } catch {
    return "";
  }
}

/**
 * Mask any embedded password in a proxy URL for safe logging and UI display.
 * Example: `http://user:secret@127.0.0.1:42251` -> `http://user:***@127.0.0.1:42251`
 */
export function maskProxyUrl(raw: string): string {
  const clean = sanitizeProxyUrl(raw);
  if (!clean) return "";
  try {
    const parsed = new URL(clean);
    if (!parsed.username && !parsed.password) {
      return clean;
    }
    const auth = parsed.password
      ? `${decodeURIComponent(parsed.username)}:***@`
      : `${decodeURIComponent(parsed.username)}@`;
    const pathPart = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.protocol}//${auth}${parsed.host}${pathPart}${parsed.search}`;
  } catch {
    return "";
  }
}

function formatHostPort(host: string, port: number): string {
  const bare = host.replace(/^\[|\]$/g, "");
  return bare.includes(":") ? `[${bare}]:${port}` : `${bare}:${port}`;
}

class HttpConnectProxyAgent extends https.Agent {
  private readonly proxyUrl: URL;
  private readonly connectTimeoutMs: number;

  constructor(proxyUrl: string, connectTimeoutMs = 15_000) {
    super({ keepAlive: false });
    const sanitized = sanitizeProxyUrl(proxyUrl);
    if (!sanitized) {
      throw new Error("Invalid proxy URL (must be http:// or https://)");
    }
    this.proxyUrl = new URL(sanitized);
    this.connectTimeoutMs = connectTimeoutMs;
  }

  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const reqOpts = options as https.RequestOptions & {
      host?: string;
      hostname?: string;
      port?: number | string;
    };
    const targetHost = String(reqOpts.host || reqOpts.hostname || "");
    const targetPort = Number(reqOpts.port || 443);
    const authority = formatHostPort(targetHost, targetPort);

    const headers: Record<string, string> = {
      Host: authority,
      "Proxy-Connection": "Keep-Alive",
    };

    if (this.proxyUrl.username || this.proxyUrl.password) {
      const user = decodeURIComponent(this.proxyUrl.username);
      const pass = decodeURIComponent(this.proxyUrl.password);
      headers["Proxy-Authorization"] = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
    }

    const proxyPort = this.proxyUrl.port
      ? Number(this.proxyUrl.port)
      : this.proxyUrl.protocol === "https:"
        ? 443
        : 80;

    let settled = false;
    const finish = (err: Error | null, socket?: Duplex) => {
      if (settled) return;
      settled = true;
      callback?.(err, socket as Duplex);
    };

    const transport = this.proxyUrl.protocol === "https:" ? https : http;
    const req = transport.request({
      host: this.proxyUrl.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      headers,
      timeout: this.connectTimeoutMs,
    });

    req.on("timeout", () => {
      req.destroy(new Error(`Proxy CONNECT timeout after ${this.connectTimeoutMs}ms`));
    });

    req.on("error", (err) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });

    req.on("connect", (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode ?? "unknown"}`));
        return;
      }

      if (head && head.length > 0) {
        socket.unshift(head);
      }

      const servername =
        typeof (options as tls.ConnectionOptions).servername === "string"
          ? (options as tls.ConnectionOptions).servername
          : targetHost.replace(/^\[|\]$/g, "");

      const tlsOptions: tls.ConnectionOptions = {
        socket,
        servername: servername && !/^\d+\.\d+\.\d+\.\d+$/.test(servername) ? servername : undefined,
        rejectUnauthorized: (options as tls.ConnectionOptions).rejectUnauthorized ?? true,
      };

      const tlsSocket = tls.connect(tlsOptions);
      tlsSocket.once("error", (tlsErr) => {
        finish(tlsErr instanceof Error ? tlsErr : new Error(String(tlsErr)));
      });
      finish(null, tlsSocket);
    });

    req.end();
    return undefined;
  }
}

/**
 * Create a zero-dependency HTTPS proxy agent performing HTTP CONNECT tunneling.
 * Pass together with Axios `{ proxy: false, httpsAgent }`.
 */
export function createHttpProxyAgent(proxyUrl: string, timeoutMs = 15_000): https.Agent {
  return new HttpConnectProxyAgent(proxyUrl, timeoutMs);
}

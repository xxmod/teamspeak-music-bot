import http from "node:http";
import https from "node:https";
import net from "node:net";
import { describe, it, expect, afterEach } from "vitest";
import { createHttpProxyAgent, maskProxyUrl, sanitizeProxyUrl } from "./http.js";

describe("proxy URL sanitization and masking", () => {
  it("accepts valid http and https proxy URLs and rejects invalid ones", () => {
    expect(sanitizeProxyUrl("http://127.0.0.1:42251")).toBe("http://127.0.0.1:42251");
    expect(sanitizeProxyUrl("  https://user:pass@proxy.example.com:8443  ")).toBe(
      "https://user:pass@proxy.example.com:8443",
    );
    expect(sanitizeProxyUrl("")).toBe("");
    expect(sanitizeProxyUrl("   ")).toBe("");
    expect(sanitizeProxyUrl("socks5://127.0.0.1:1080")).toBe("");
    expect(sanitizeProxyUrl("javascript:alert(1)")).toBe("");
    expect(sanitizeProxyUrl("not-a-url")).toBe("");
  });

  it("masks embedded proxy passwords without leaking secrets", () => {
    expect(maskProxyUrl("http://127.0.0.1:42251")).toBe("http://127.0.0.1:42251");
    expect(maskProxyUrl("http://alice:superSecret@127.0.0.1:42251")).toBe(
      "http://alice:***@127.0.0.1:42251",
    );
    expect(maskProxyUrl("http://alice:superSecret@127.0.0.1:42251")).not.toContain(
      "superSecret",
    );
    expect(maskProxyUrl("")).toBe("");
  });
});

describe("createHttpProxyAgent", () => {
  const servers: Array<http.Server | net.Server> = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
    );
  });

  it("performs HTTP CONNECT handshake with Basic auth and tunnels to target", async () => {
    const receivedConnects: Array<{ url?: string; auth?: string }> = [];

    // Mock HTTP CONNECT proxy that rejects CONNECT with 407 unless auth matches,
    // and when auth matches establishes a real TCP tunnel (or returns custom status).
    const proxyServer = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });

    proxyServer.on("connect", (req, clientSocket) => {
      const auth = req.headers["proxy-authorization"];
      receivedConnects.push({ url: req.url, auth });
      const expected = `Basic ${Buffer.from("bot:s3cr3t").toString("base64")}`;
      if (auth !== expected) {
        clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
        clientSocket.destroy();
        return;
      }
      // Return 503 after verifying auth + authority so we test handshake cleanly
      // without needing self-signed TLS certs in CI.
      clientSocket.write("HTTP/1.1 503 Verified Auth Tunnel\r\n\r\n");
      clientSocket.destroy();
    });

    servers.push(proxyServer);
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
    const port = (proxyServer.address() as net.AddressInfo).port;

    const agent = createHttpProxyAgent(`http://bot:s3cr3t@127.0.0.1:${port}`, 3000);

    await expect(
      new Promise((resolve, reject) => {
        const req = https.request(
          {
            host: "amp-api.music.apple.com",
            port: 443,
            path: "/v1/test",
            method: "GET",
            agent,
          },
          resolve,
        );
        req.on("error", reject);
        req.end();
      }),
    ).rejects.toThrow(/Proxy CONNECT failed with HTTP 503/);

    expect(receivedConnects).toHaveLength(1);
    expect(receivedConnects[0].url).toBe("amp-api.music.apple.com:443");
    expect(receivedConnects[0].auth).toBe(
      `Basic ${Buffer.from("bot:s3cr3t").toString("base64")}`,
    );
    agent.destroy();
  });

  it("throws on invalid proxy URL", () => {
    expect(() => createHttpProxyAgent("ftp://127.0.0.1:21")).toThrow();
  });
});

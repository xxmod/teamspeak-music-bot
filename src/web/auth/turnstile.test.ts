import { describe, it, expect, vi } from "vitest";
import {
  CLOUDFLARE_TEST_SECRETS,
  TURNSTILE_LOGIN_ACTION,
  collectExpectedHostnames,
  extractHostname,
  isTurnstileActive,
  probeTurnstileSecret,
  verifyTurnstileToken,
} from "./turnstile.js";

describe("turnstile helpers", () => {
  it("isTurnstileActive requires enabled=true and non-empty siteKey and secretKey", () => {
    expect(isTurnstileActive(undefined)).toBe(false);
    expect(isTurnstileActive({ enabled: false, siteKey: "s", secretKey: "k" })).toBe(false);
    expect(isTurnstileActive({ enabled: true, siteKey: "", secretKey: "k" })).toBe(false);
    expect(isTurnstileActive({ enabled: true, siteKey: "s", secretKey: "   " })).toBe(false);
    expect(isTurnstileActive({ enabled: true, siteKey: "0xSITE", secretKey: "0xSEC" })).toBe(true);
  });

  it("extractHostname normalizes hosts, ports, URLs, and IPv6 literals", () => {
    expect(extractHostname("localhost:3000")).toBe("localhost");
    expect(extractHostname("127.0.0.1:8080")).toBe("127.0.0.1");
    expect(extractHostname("https://Music.Example.COM:8443/login")).toBe("music.example.com");
    expect(extractHostname("[::1]:3000")).toBe("::1");
    expect(extractHostname("example.com.")).toBe("example.com");
    expect(extractHostname("")).toBeNull();
    expect(extractHostname(undefined)).toBeNull();
  });

  it("collectExpectedHostnames gathers req.hostname, Host header, and publicUrl", () => {
    const req = {
      hostname: "127.0.0.1",
      get: (header: string) => (header.toLowerCase() === "host" ? "localhost:3000" : undefined),
    };
    const hosts = collectExpectedHostnames(req, "https://bot.example.com/app");
    expect([...hosts].sort()).toEqual(["127.0.0.1", "bot.example.com", "localhost"]);
  });
});

describe("verifyTurnstileToken", () => {
  const baseExpected = new Set(["localhost", "bot.example.com"]);

  it("rejects missing, non-string, or oversized tokens before calling fetch", async () => {
    const fetchSpy = vi.fn();
    for (const bad of [undefined, null, 123, "", "a".repeat(2049)]) {
      const res = await verifyTurnstileToken({
        secretKey: "0xSECRET",
        token: bad,
        expectedAction: TURNSTILE_LOGIN_ACTION,
        expectedHostnames: baseExpected,
        fetchImpl: fetchSpy as unknown as typeof fetch,
      });
      expect(res).toEqual({ ok: false, reason: "missing_or_invalid_token" });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("passes when siteverify returns success=true, matching action, and allowed hostname", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ success: true, action: "login", hostname: "bot.example.com" }),
        { status: 200 },
      ),
    );
    const res = await verifyTurnstileToken({
      secretKey: "0xREAL_SECRET",
      token: "valid-token",
      remoteIp: "203.0.113.5",
      expectedAction: TURNSTILE_LOGIN_ACTION,
      expectedHostnames: baseExpected,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(res).toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0];
    const body = init.body as URLSearchParams;
    expect(body.get("secret")).toBe("0xREAL_SECRET");
    expect(body.get("response")).toBe("valid-token");
    expect(body.get("remoteip")).toBe("203.0.113.5");
  });

  it("rejects when siteverify returns success=false", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: false, "error-codes": ["timeout-or-duplicate"] }), {
        status: 200,
      }),
    );
    const res = await verifyTurnstileToken({
      secretKey: "0xREAL_SECRET",
      token: "replayed",
      expectedAction: TURNSTILE_LOGIN_ACTION,
      expectedHostnames: baseExpected,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(res).toEqual({ ok: false, reason: "verification_failed" });
  });

  it("rejects mismatched action or unapproved hostname", async () => {
    const wrongActionFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, action: "signup", hostname: "localhost" }), {
        status: 200,
      }),
    );
    expect(
      await verifyTurnstileToken({
        secretKey: "0xREAL_SECRET",
        token: "tok",
        expectedAction: TURNSTILE_LOGIN_ACTION,
        expectedHostnames: baseExpected,
        fetchImpl: wrongActionFetch as unknown as typeof fetch,
      }),
    ).toEqual({ ok: false, reason: "action_mismatch" });

    const wrongHostFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, action: "login", hostname: "evil.example.com" }), {
        status: 200,
      }),
    );
    expect(
      await verifyTurnstileToken({
        secretKey: "0xREAL_SECRET",
        token: "tok",
        expectedAction: TURNSTILE_LOGIN_ACTION,
        expectedHostnames: baseExpected,
        fetchImpl: wrongHostFetch as unknown as typeof fetch,
      }),
    ).toEqual({ ok: false, reason: "hostname_mismatch" });
  });

  it("skips action/hostname strict check for official Cloudflare test secret keys", async () => {
    const testSecret = [...CLOUDFLARE_TEST_SECRETS][0];
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, hostname: "example.com" }), { status: 200 }),
    );
    const res = await verifyTurnstileToken({
      secretKey: testSecret,
      token: "XXXX.DUMMY.TOKEN.XXXX",
      expectedAction: TURNSTILE_LOGIN_ACTION,
      expectedHostnames: baseExpected,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(res).toEqual({ ok: true });
  });

  it("returns siteverify_unreachable when upstream returns non-2xx or throws", async () => {
    const badHttp = vi.fn().mockResolvedValue(new Response("err", { status: 503 }));
    expect(
      await verifyTurnstileToken({
        secretKey: "0xREAL",
        token: "tok",
        expectedAction: TURNSTILE_LOGIN_ACTION,
        expectedHostnames: baseExpected,
        fetchImpl: badHttp as unknown as typeof fetch,
      }),
    ).toEqual({ ok: false, reason: "siteverify_unreachable" });

    const netErr = vi.fn().mockRejectedValue(new Error("ECONNRESET"));
    expect(
      await verifyTurnstileToken({
        secretKey: "0xREAL",
        token: "tok",
        expectedAction: TURNSTILE_LOGIN_ACTION,
        expectedHostnames: baseExpected,
        fetchImpl: netErr as unknown as typeof fetch,
      }),
    ).toEqual({ ok: false, reason: "siteverify_unreachable" });
  });
});

describe("probeTurnstileSecret", () => {
  it("treats invalid-input-response without invalid-input-secret as valid secret", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-response"] }), {
        status: 200,
      }),
    );
    const res = await probeTurnstileSecret({
      secretKey: "0xREAL_SECRET",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(res.ok).toBe(true);
  });

  it("rejects invalid-input-secret", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-secret"] }), {
        status: 200,
      }),
    );
    const res = await probeTurnstileSecret({
      secretKey: "0xBAD",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("invalid-input-secret");
  });

  it("reports network errors cleanly", async () => {
    const fetchSpy = vi.fn().mockRejectedValue(new Error("timeout"));
    const res = await probeTurnstileSecret({
      secretKey: "0xREAL",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("challenges.cloudflare.com");
  });
});

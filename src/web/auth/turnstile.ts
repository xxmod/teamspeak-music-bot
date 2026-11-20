import type { TurnstileConfig } from "../../data/config.js";

export interface TurnstileHostRequest {
  hostname?: string;
  get(name: string): string | string[] | undefined;
}

export const TURNSTILE_SITEVERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const TURNSTILE_LOGIN_ACTION = "login";
export const TURNSTILE_MAX_TOKEN_LENGTH = 2048;

export const CLOUDFLARE_TEST_SECRETS = new Set([
  "1x0000000000000000000000000000000AA",
  "2x0000000000000000000000000000000AA",
  "3x0000000000000000000000000000000AA",
]);

interface SiteverifyPayload {
  success?: boolean;
  action?: string;
  hostname?: string;
  "error-codes"?: unknown;
}

export function isTurnstileActive(cfg?: TurnstileConfig): boolean {
  return Boolean(
    cfg &&
      cfg.enabled === true &&
      cfg.siteKey.trim().length > 0 &&
      cfg.secretKey.trim().length > 0,
  );
}

export function extractHostname(hostOrUrl: string | undefined): string | null {
  if (typeof hostOrUrl !== "string") return null;
  const trimmed = hostOrUrl.trim();
  if (!trimmed) return null;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  try {
    const hostname = new URL(candidate).hostname
      .toLowerCase()
      .replace(/\.$/, "")
      .replace(/^\[|\]$/g, "");
    return hostname || null;
  } catch {
    return null;
  }
}

export function collectExpectedHostnames(
  req: TurnstileHostRequest,
  publicUrl?: string,
): Set<string> {
  const hosts = new Set<string>();
  const add = (raw: string | undefined) => {
    const h = extractHostname(raw);
    if (h) hosts.add(h);
  };
  add(req.hostname);
  const rawHost = req.get("host");
  add(Array.isArray(rawHost) ? rawHost[0] : rawHost);
  if (publicUrl) add(publicUrl);
  return hosts;
}

export interface VerifyTurnstileInput {
  secretKey: string;
  token: unknown;
  remoteIp?: string;
  expectedAction: string;
  expectedHostnames: Set<string>;
  fetchImpl?: typeof fetch;
}

export type VerifyTurnstileResult =
  | { ok: true }
  | { ok: false; reason: string };

export async function verifyTurnstileToken(
  input: VerifyTurnstileInput,
): Promise<VerifyTurnstileResult> {
  const { secretKey, token, remoteIp, expectedAction, expectedHostnames } = input;
  const fetchFn = input.fetchImpl ?? fetch;

  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > TURNSTILE_MAX_TOKEN_LENGTH ||
    !secretKey ||
    expectedHostnames.size === 0
  ) {
    return { ok: false, reason: "missing_or_invalid_token" };
  }

  let result: SiteverifyPayload;
  try {
    const body = new URLSearchParams({
      secret: secretKey,
      response: token,
    });
    if (remoteIp) {
      body.set("remoteip", remoteIp);
    }

    const r = await fetchFn(TURNSTILE_SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(10_000),
      body,
    });
    if (!r.ok) {
      return { ok: false, reason: "siteverify_unreachable" };
    }
    result = (await r.json()) as SiteverifyPayload;
  } catch {
    return { ok: false, reason: "siteverify_unreachable" };
  }

  if (result?.success !== true) {
    return { ok: false, reason: "verification_failed" };
  }

  if (!CLOUDFLARE_TEST_SECRETS.has(secretKey)) {
    if (result.action !== expectedAction) {
      return { ok: false, reason: "action_mismatch" };
    }
    const normalizedHost = extractHostname(
      typeof result.hostname === "string" ? result.hostname : undefined,
    );
    if (!normalizedHost || !expectedHostnames.has(normalizedHost)) {
      return { ok: false, reason: "hostname_mismatch" };
    }
  }

  return { ok: true };
}

export async function probeTurnstileSecret(input: {
  secretKey: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const secretKey = input.secretKey.trim();
  const fetchFn = input.fetchImpl ?? fetch;
  if (!secretKey) {
    return { ok: false, error: "请先填写密钥 (Secret Key)" };
  }

  let result: SiteverifyPayload;
  try {
    const r = await fetchFn(TURNSTILE_SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({
        secret: secretKey,
        response: "XXXX.DUMMY.TOKEN.XXXX",
      }),
    });
    if (!r.ok) {
      return {
        ok: false,
        error: "无法连接 Cloudflare 验证接口 (challenges.cloudflare.com)，请检查服务器网络环境",
      };
    }
    result = (await r.json()) as SiteverifyPayload;
  } catch {
    return {
      ok: false,
      error: "无法连接 Cloudflare 验证接口 (challenges.cloudflare.com)，请检查服务器网络环境",
    };
  }

  const errorCodes = Array.isArray(result?.["error-codes"])
    ? result["error-codes"].filter((c): c is string => typeof c === "string")
    : [];

  if (errorCodes.includes("invalid-input-secret")) {
    return {
      ok: false,
      error: "密钥无效 (invalid-input-secret)，请核对 Secret Key",
    };
  }

  if (
    result?.success === true ||
    (result?.success === false && errorCodes.includes("invalid-input-response"))
  ) {
    return {
      ok: true,
      message: "密钥有效，服务端可正常连接 Cloudflare 验证服务",
    };
  }

  return {
    ok: false,
    error: errorCodes.length > 0 ? `验证失败 (${errorCodes.join(", ")})` : "密钥验证失败",
  };
}

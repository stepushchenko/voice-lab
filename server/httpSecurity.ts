import type { IncomingMessage, ServerResponse } from "node:http";

const MAX_BODY_BYTES = 64 * 1024;
const BODY_TIMEOUT_MS = 5000;
const ALLOWED_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;
const LOCALHOST_ORIGIN_PORT_RE = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})$/i;
const DEFAULT_APP_PORTS = new Set(["5173", "5174", "4173", "8788"]);

export class BodyTooLargeError extends Error {
  constructor() {
    super("request body exceeds 64 KB limit");
  }
}

export class RequestTimeoutError extends Error {
  constructor() {
    super("request body timed out");
  }
}

class InvalidJsonError extends Error {
  constructor() {
    super("body must be valid JSON");
  }
}

export function headerValue(raw: string | string[] | undefined): string {
  return Array.isArray(raw) ? (raw[0] ?? "") : (raw ?? "");
}

export function safeDecode(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function extractEphemeralToken(req: IncomingMessage): string {
  const auth = headerValue(req.headers.authorization);
  const bearer = auth.match(/^Bearer\s+(\S+)$/i);
  if (bearer) return bearer[1];
  return headerValue(req.headers["x-vibe-token"]).trim();
}

export function isJsonContentType(req: IncomingMessage): boolean {
  const raw = headerValue(req.headers["content-type"]).toLowerCase();
  return raw.split(";")[0].trim() === "application/json";
}

export function isAllowedHost(host: string): boolean {
  return ALLOWED_HOST_RE.test(host);
}

export function isAllowedOrigin(origin: string, host: string, extraAllowed: Set<string>): boolean {
  const norm = origin.toLowerCase();
  if (extraAllowed.has(norm)) return true;
  if (norm === `http://${host.toLowerCase()}`) return true;
  const match = origin.match(LOCALHOST_ORIGIN_PORT_RE);
  return Boolean(match && DEFAULT_APP_PORTS.has(match[2]));
}

async function readBoundedBytes(req: IncomingMessage, timeoutMs: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    req.destroy(new RequestTimeoutError());
  }, timeoutMs);
  timer.unref?.();
  try {
    for await (const chunk of req) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
      total += buf.length;
      if (total > MAX_BODY_BYTES) throw new BodyTooLargeError();
      chunks.push(buf);
    }
  } catch (err) {
    if (timedOut || err instanceof RequestTimeoutError) throw new RequestTimeoutError();
    if (err instanceof BodyTooLargeError) throw err;
    throw new InvalidJsonError();
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks);
}

export async function drainBody(req: IncomingMessage, timeoutMs = BODY_TIMEOUT_MS): Promise<void> {
  await readBoundedBytes(req, timeoutMs);
}

export async function readJsonBody(
  req: IncomingMessage,
  timeoutMs = BODY_TIMEOUT_MS,
): Promise<unknown> {
  const text = (await readBoundedBytes(req, timeoutMs)).toString("utf8");
  if (!text.trim()) throw new InvalidJsonError();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new InvalidJsonError();
  }
}

export function baseHeaders(allowedOrigin: string | null, extra?: Record<string, string>) {
  const headers: Record<string, string> = {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    vary: "Origin",
    ...extra,
  };
  if (allowedOrigin) {
    headers["access-control-allow-origin"] = allowedOrigin;
    headers["access-control-allow-headers"] =
      "content-type,authorization,x-vibe-token,x-safety-client";
    headers["access-control-allow-methods"] = "GET,POST,DELETE,OPTIONS";
    headers["access-control-max-age"] = "86400";
  }
  return headers;
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  allowedOrigin: string | null,
  extra?: Record<string, string>,
): void {
  res.writeHead(
    status,
    baseHeaders(allowedOrigin, { "content-type": "application/json; charset=utf-8", ...extra }),
  );
  res.end(JSON.stringify(body));
}

import type { IncomingMessage, ServerResponse } from "node:http";
import { COPY_SCRIPT, COPY_SCRIPT_SOURCE } from "./copy.ts";
import type { Html } from "./html.ts";

/** The longest form lists everyone who can open an app, twice. 128 KiB is enough for a thousand people and far below anything that would hurt. */
export const BODY_LIMIT = 128 * 1024;

/**
 * No script may run, from anywhere: the page has none, so an injected one
 * has nowhere to come from. The one exception is below. Styles and pictures only from this origin, forms
 * post only here, and no other site may frame the page.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "style-src 'self'",
  "img-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");

/**
 * For a page with something to copy. It lets in one script by the hash of its
 * text, so an injected or altered one still can't run, and that one still has
 * nowhere to send anything.
 */
export const COPY_PAGE_POLICY = `${CONTENT_SECURITY_POLICY}; script-src ${COPY_SCRIPT_SOURCE}`;

export function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  res.setHeader("X-Content-Type-Options", "nosniff");
  // same-origin, not no-referrer: under no-referrer a browser sends
  // `Origin: null` with this page's own form posts, which would defeat the
  // exact Origin check on every POST. same-origin still sends no referrer to
  // any other site, the provider included.
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Strict-Transport-Security", "max-age=31536000");
  // For browsers too old to read frame-ancestors.
  res.setHeader("X-Frame-Options", "DENY");
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

export function sendHtml(res: ServerResponse, status: number, page: Html): void {
  const body = Buffer.from(page.value, "utf8");
  if (page.value.includes(COPY_SCRIPT.value)) res.setHeader("Content-Security-Policy", COPY_PAGE_POLICY);
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Content-Length": body.length });
  res.end(body);
}

export function sendText(res: ServerResponse, status: number, text: string): void {
  const body = Buffer.from(text, "utf8");
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Content-Length": body.length });
  res.end(body);
}

/** 303, so a redirect after a POST is followed with a GET. */
export function redirect(res: ServerResponse, location: string): void {
  res.writeHead(303, { Location: location, "Content-Length": 0 });
  res.end();
}

export function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    // The first of a repeated name wins, so a cookie set for a parent
    // domain cannot shadow this host's own by coming later.
    if (!cookies.has(name)) cookies.set(name, part.slice(index + 1).trim());
  }
  return cookies;
}

/**
 * Every cookie is `__Host-` prefixed, which the browser accepts only with
 * Secure, Path=/ and no Domain, so it never leaves this exact host.
 */
export function cookie(name: string, value: string, options: { sameSite: "Strict" | "Lax"; maxAgeSeconds?: number }): string {
  const parts = [`${name}=${value}`, "Path=/", "Secure", "HttpOnly", `SameSite=${options.sameSite}`];
  if (options.maxAgeSeconds !== undefined) parts.push(`Max-Age=${options.maxAgeSeconds}`);
  return parts.join("; ");
}

export function clearCookie(name: string, sameSite: "Strict" | "Lax"): string {
  return cookie(name, "", { sameSite, maxAgeSeconds: 0 });
}

export function appendCookie(res: ServerResponse, value: string): void {
  const existing = res.getHeader("Set-Cookie");
  const list = Array.isArray(existing) ? existing : existing === undefined ? [] : [String(existing)];
  res.setHeader("Set-Cookie", [...list, value]);
}

/** Reads a urlencoded form body, refusing other types and anything over the limit. */
export async function readForm(req: IncomingMessage, limit = BODY_LIMIT): Promise<URLSearchParams> {
  const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") throw new HttpError(415, "Forms only.");
  const declared = Number(req.headers["content-length"] ?? "0");
  if (declared > limit) throw new HttpError(413, "That form is too large.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) throw new HttpError(413, "That form is too large.");
    chunks.push(buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

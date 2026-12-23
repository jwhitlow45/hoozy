import { createHash } from "node:crypto";
import { ConflictError, ProviderError } from "../provider.ts";

/**
 * What the adapters that speak to a provider's HTTP API share: a small JSON
 * client, and versions for people, since those APIs have none.
 */

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 8 * 1024 * 1024;

/** The API answered, and the answer was no. Adapters turn the ones an admin can act on into words. */
export class ApiError extends Error {
  readonly status: number;
  /** The parsed body, when it was JSON. */
  readonly body: unknown;
  constructor(method: string, path: string, status: number, body: unknown) {
    super(`${method} ${path} answered ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

/** The provider turned this app away: its credential is no good any more, or may not do this. */
export class RefusedError extends ProviderError {
  readonly status: number;
  /** The parsed body, when it was JSON. */
  readonly body: unknown;
  constructor(name: string, method: string, path: string, status: number, body: unknown) {
    super(`${name} refused this app’s access. Its token may have expired, or may not be allowed to do this.`, `${name}: ${method} ${path} answered ${status}`);
    this.name = "RefusedError";
    this.status = status;
    this.body = body;
  }
}

export interface ApiOptions {
  /** The provider's name, for messages. */
  name: string;
  /** With no slash at the end. */
  url: string;
  /** Headers that carry this app's credential, asked for on every request so one that expires can be renewed. */
  authorize: () => Promise<Record<string, string>> | Record<string, string>;
}

export type Query = Record<string, string | number | boolean | undefined>;

export class Api {
  readonly #options: ApiOptions;

  constructor(options: ApiOptions) {
    this.#options = options;
  }

  get<T>(path: string, query: Query = {}): Promise<T> {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) if (value !== undefined) params.set(name, String(value));
    return this.request<T>("GET", params.size > 0 ? `${path}?${params}` : path);
  }

  /**
   * One request. Build paths with segment(), never from raw text. The body
   * is sent as JSON, or as a form when it is URLSearchParams. The answer is
   * undefined when it has no body.
   *
   * A refused credential, too many requests and an unreachable provider
   * become ProviderError here, as they mean the same for every request. Anything else that is not
   * a success is an ApiError for the adapter.
   */
  async request<T = void>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
    const { name, url } = this.#options;
    // The query can hold a username, so messages for the log leave it out.
    const plain = path.split("?")[0]!;
    let status: number;
    let text: string;
    try {
      const response = await fetch(url + path, {
        method,
        headers: { accept: "application/json", ...(body !== undefined && !(body instanceof URLSearchParams) ? { "content-type": "application/json" } : {}), ...(await this.#options.authorize()) },
        ...(body === undefined ? {} : { body: body instanceof URLSearchParams ? body : JSON.stringify(body) }),
        // A redirect could carry the credential to another host.
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = response.status;
      text = await readText(response, name);
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      // Only the cause's words: fetch's own message quotes a header it can't send, and one of them is the credential.
      const { name: kind, cause } = error as Error;
      throw new ProviderError(`${name} isn’t answering. Try again in a minute.`, `${name}: ${method} ${plain}: ${cause instanceof Error ? cause.message : kind}`);
    }
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }
    if (status === 401 || status === 403) throw new RefusedError(name, method, plain, status, parsed);
    if (status === 429) throw new ProviderError(`${name} is getting too many requests. Try again in a minute.`, `${name}: ${method} ${plain} answered 429`);
    if (status < 200 || status > 299) throw new ApiError(method, plain, status, parsed);
    if (text && parsed === undefined) throw new ProviderError(`${name} sent an answer this app can’t read. Check PROVIDER_URL.`, `${name}: ${method} ${plain} sent something other than JSON`);
    return parsed as T;
  }
}

async function readText(response: Response, name: string): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new ProviderError(`${name} sent a longer answer than this app can take.`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** One value as a path segment, which can't climb out of its place. */
export function segment(value: string | number): string {
  const text = String(value);
  if (text === "" || text === "." || text === "..") throw new Error("not a path segment");
  return encodeURIComponent(text);
}

/**
 * A version for something the API gives none: a digest of what the page
 * showed. The API has no way to change a person only if they are still as
 * they were, so an adapter reads them again and compares just before it
 * writes. A change in the moment between the two is not caught.
 */
export function versionOf(...shown: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(shown)).digest("base64url").slice(0, 32);
}

export function refuseStale(current: { version: string } | undefined, version: string): void {
  if (current?.version !== version) throw new ConflictError();
}

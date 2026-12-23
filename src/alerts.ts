import { describe } from "./actions.ts";
import { type AuditEntry, ITSELF } from "./audit.ts";
import { APP_NAME } from "./logo.ts";

/**
 * A message to Slack or ntfy for each change made here, and for what the
 * provider reports by itself. They go out on their own time: a change never
 * waits for one, and one that can't be sent never fails a change.
 */

export interface AlertSettings {
  /** Anyone who has it can send here, or with ntfy read what is sent, so it is a secret and never logged. */
  url: string;
  format: "slack" | "ntfy";
  /** An access token for an ntfy server that asks for one. */
  token: string | undefined;
}

export interface AlertsOptions {
  /** The app's own address, which a tap on an ntfy message opens. */
  publicOrigin: string;
  log: (message: string) => void;
  fetch?: typeof fetch;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

const TIMEOUT_MS = 10_000;
/** The waits before a second and a third try. */
const RETRY_MS = [2_000, 20_000];
/** One save can make many alerts. Waiting this long puts them in one message. */
const GATHER_MS = 1_000;
const LINES_PER_MESSAGE = 15;
const LINE_MAX = 200;
/** While nothing gets through, the oldest are kept, as they say how it began. */
const WAITING_MAX = 100;

class AlertError extends Error {
  readonly again: boolean;
  constructor(message: string, again: boolean) {
    super(message);
    this.again = again;
  }
}

export class Alerts {
  readonly service: string;
  readonly #settings: AlertSettings;
  readonly #publicOrigin: string;
  readonly #log: (message: string) => void;
  readonly #fetch: typeof fetch;
  readonly #now: () => Date;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #waiting: string[] = [];
  #missed = 0;
  #sending: Promise<void> | undefined;
  #last: { time: Date; problem: string | undefined } | undefined;

  constructor(settings: AlertSettings, options: AlertsOptions) {
    this.service = settings.format === "slack" ? "Slack" : "ntfy";
    this.#settings = settings;
    this.#publicOrigin = options.publicOrigin;
    this.#log = options.log;
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? (() => new Date());
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()));
  }

  /** How the newest message went, if there was one. */
  get last(): { time: Date; problem: string | undefined } | undefined {
    return this.#last;
  }

  send(text: string): void {
    if (this.#waiting.length >= WAITING_MAX) {
      this.#missed++;
      return;
    }
    this.#waiting.push(line(text));
    this.#sending ??= this.#run();
  }

  /** Sends one now, and returns what went wrong, if anything did. */
  async test(): Promise<string | undefined> {
    await this.#deliver("This is a test. Alerts work.", []);
    return this.#last?.problem;
  }

  /** Resolves once nothing is waiting. */
  async settled(): Promise<void> {
    await this.#sending;
  }

  async #run(): Promise<void> {
    while (this.#waiting.length > 0) {
      await this.#sleep(GATHER_MS);
      const lines = this.#waiting.splice(0, LINES_PER_MESSAGE);
      if (this.#waiting.length === 0 && this.#missed > 0) {
        lines.push(`And ${this.#missed} more. The log has them all.`);
        this.#missed = 0;
      }
      await this.#deliver(lines.join("\n"), RETRY_MS);
    }
    // In the same step as the check above, so no message is left waiting with nobody to send it.
    this.#sending = undefined;
  }

  async #deliver(text: string, retries: number[]): Promise<void> {
    for (const wait of [...retries, undefined]) {
      try {
        await this.#post(text);
        this.#last = { time: this.#now(), problem: undefined };
        return;
      } catch (error) {
        const { message, again } = error instanceof AlertError ? error : { message: `the message could not be made (${(error as Error).name})`, again: false };
        this.#last = { time: this.#now(), problem: message };
        this.#log(`alerts: ${this.service}: ${message}`);
        if (!again || wait === undefined) return;
        await this.#sleep(wait);
      }
    }
  }

  async #post(text: string): Promise<void> {
    const { url, format, token } = this.#settings;
    const request =
      format === "slack"
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify({ text: escapeSlack(text), mrkdwn: false }) }
        : { headers: { "content-type": "text/plain; charset=utf-8", title: APP_NAME, click: this.#publicOrigin, ...(token && { authorization: `Bearer ${token}` }) }, body: text };
    let status: number;
    try {
      const response = await this.#fetch(url, { method: "POST", ...request, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      status = response.status;
      await response.body?.cancel();
    } catch (error) {
      // Only what kind of failure it was: the message can quote the address or the token.
      const { name, cause } = error as Error & { cause?: { code?: unknown } };
      throw new AlertError(`it isn't answering (${typeof cause?.code === "string" ? cause.code : name})`, true);
    }
    if (status >= 200 && status < 300) return;
    throw new AlertError(`it answered ${status}`, status === 429 || status >= 500);
  }
}

/** One change as one line, such as "alex: Disabled Robin (from 203.0.113.7)". */
export function alertFor(entry: AuditEntry): string | undefined {
  // Leaving is not news.
  if (entry.action === "sign-out") return undefined;
  const words = describe(entry, entry.name ?? entry.target).join("");
  return `${entry.actor === ITSELF ? "Automatic" : entry.actor}: ${words}${entry.ip ? ` (from ${entry.ip})` : ""}`;
}

/** No line breaks, so a name can't pass for a message of its own. */
function line(text: string): string {
  const plain = text.replaceAll("\u2011", "-").replace(/[\s\p{Cc}]+/gu, " ").trim();
  const letters = [...plain];
  return letters.length > LINE_MAX ? `${letters.slice(0, LINE_MAX - 1).join("")}…` : plain;
}

/** The three characters Slack gives a meaning, so a name can't mention a whole channel or pass for a link. */
function escapeSlack(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

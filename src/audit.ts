import { appendFile, mkdir, open } from "node:fs/promises";
import { join } from "node:path";

/**
 * A JSON line per change made through this app, kept in its own data folder.
 * It never holds a password, a hash or a one-time code: only who did what to
 * whom, when, and from where.
 */

export interface AuditEntry {
  time: string;
  actor: string;
  action: string;
  target: string;
  /** The display name of the person changed, as it was then, so the log can still name someone after they are deleted. */
  name?: string;
  detail?: string;
  ip?: string;
}

/** The actor of a change this app made by itself, with no admin behind it. No username is empty. */
export const ITSELF = "";

/** How much of the end of the file is read to show recent entries. */
const TAIL_BYTES = 256 * 1024;

export class AuditLog {
  readonly path: string;
  readonly #now: () => Date;
  #listener: ((entry: AuditEntry) => void) | undefined;

  constructor(dataDir: string, now: () => Date = () => new Date()) {
    this.path = join(dataDir, "audit.jsonl");
    this.#now = now;
  }

  /** Calls this with every entry from now on. */
  listen(listener: (entry: AuditEntry) => void): void {
    this.#listener = listener;
  }

  async record(entry: Omit<AuditEntry, "time">): Promise<void> {
    const whole = { time: this.#now().toISOString(), ...entry };
    // First, so a full disk doesn't also keep a change that was already made quiet.
    this.#listener?.(whole);
    await mkdir(join(this.path, ".."), { recursive: true, mode: 0o700 });
    await appendFile(this.path, `${JSON.stringify(whole)}\n`, { mode: 0o600 });
  }

  /** The newest entries first. A line that does not parse is skipped rather than hiding the rest. */
  async recent(limit: number): Promise<AuditEntry[]> {
    let handle;
    try {
      handle = await open(this.path, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    let text: string;
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, size - length);
      text = buffer.subarray(0, bytesRead).toString("utf8");
      // The read may start mid-line. Drop that partial first line.
      if (length < size) text = text.slice(text.indexOf("\n") + 1);
    } finally {
      await handle.close();
    }
    const entries: AuditEntry[] = [];
    for (const line of text.split("\n").reverse()) {
      if (entries.length >= limit) break;
      if (!line.trim()) continue;
      try {
        const value: unknown = JSON.parse(line);
        if (isEntry(value)) entries.push(value);
      } catch {
        // Skipped, as above.
      }
    }
    return entries;
  }
}

function isEntry(value: unknown): value is AuditEntry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.time === "string" && typeof entry.actor === "string" && typeof entry.action === "string" && typeof entry.target === "string";
}

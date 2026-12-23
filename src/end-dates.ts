import { readFileSync } from "node:fs";
import { mkdir, open, rename } from "node:fs/promises";
import { dirname, join } from "node:path";

/**
 * The last day of each account that has one, kept in this app's own data
 * folder because not every provider has a place for it. The day itself
 * still counts: the account is disabled once it is over, by the clock and
 * time zone this app runs with.
 */

export class EndDatesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EndDatesError";
  }
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export class EndDates {
  readonly path: string;
  /** Days such as 2026-12-31, by the provider's ID for the person. */
  #days: ReadonlyMap<string, string>;

  /** Throws when the file is there and can't be read, as going on without it would leave accounts open past their last day. */
  constructor(dataDir: string) {
    this.path = join(dataDir, "end-dates.json");
    this.#days = load(this.path);
  }

  of(id: string): string | undefined {
    return this.#days.get(id);
  }

  /** The IDs of those whose last day was before this one. */
  due(today: string): string[] {
    // Written this way, days sort as text.
    return [...this.#days].filter(([, day]) => day < today).map(([id]) => id);
  }

  /** Sets someone's last day, or takes it away. The app makes one change at a time, so two never write at once. */
  async set(id: string, day: string | undefined): Promise<void> {
    if (this.#days.get(id) === day) return;
    const days = new Map(this.#days);
    if (day === undefined) days.delete(id);
    else days.set(id, day);
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const draft = `${this.path}.new`;
    const file = await open(draft, "w", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(Object.fromEntries(days), null, 2)}\n`);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(draft, this.path);
    this.#days = days;
  }
}

function load(path: string): Map<string, string> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw new EndDatesError(`${path} can't be read (${(error as NodeJS.ErrnoException).code})`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new EndDatesError(`${path} is not valid JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new EndDatesError(`${path} is not a set of days`);
  const days = Object.entries(value);
  const bad = days.find(([, day]) => typeof day !== "string" || !DAY.test(day));
  if (bad) throw new EndDatesError(`${path} has a day for ${bad[0]} that is not like 2026-12-31`);
  return new Map(days);
}

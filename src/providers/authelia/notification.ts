import { open } from "node:fs/promises";

/**
 * Authelia's filesystem notifier writes each email it would have sent to one
 * text file, replacing the one before. Without a mail
 * server this is how a one-time code reaches the person who asked for it: the
 * admin reads it here and passes it on.
 */

export interface Notification {
  /** As written in the file, for when the time cannot be parsed. */
  dateText: string;
  date: Date | undefined;
  recipientName: string;
  recipientAddress: string;
  subject: string;
  code: string | undefined;
  /** The address the action came from, as Authelia saw it. */
  sourceIp: string | undefined;
}

/**
 * Reads the newest notification out of the file's text. Authelia writes one
 * at a time, but a file that somehow holds several is read from its last
 * `Date:` line on.
 */
export function parseNotification(text: string): Notification | undefined {
  const starts = [...text.matchAll(/^Date: /gm)];
  const last = starts.at(-1);
  if (last?.index === undefined) return undefined;
  const block = text.slice(last.index).replace(/\r\n/g, "\n");
  const lines = block.split("\n");

  const header = (name: string): string => lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2).trim() ?? "";

  const dateText = header("Date").replace(/\s+m=[+-][\d.]+$/, "");
  const { name: recipientName, address: recipientAddress } = parseRecipient(header("Recipient"));

  return {
    dateText,
    date: parseGoTime(dateText),
    recipientName,
    recipientAddress,
    subject: header("Subject"),
    code: findCode(lines),
    sourceIp: /generated due to an action from (\S+?)\.?(?:\s|$)/.exec(block)?.[1],
  };
}

/**
 * The recipient as Go prints a mail address struct: `{Name address}`, where
 * the address is empty until the user has an email and the name may hold
 * spaces.
 */
function parseRecipient(value: string): { name: string; address: string } {
  const inner = value.replace(/^\{/, "").replace(/\}$/, "").trim();
  const parts = inner.split(/\s+/);
  const lastPart = parts.at(-1) ?? "";
  if (lastPart.includes("@")) return { name: parts.slice(0, -1).join(" "), address: lastPart };
  return { name: inner, address: "" };
}

/** The code sits alone on a line between two rules of dashes. */
function findCode(lines: string[]): string | undefined {
  for (let i = 0; i < lines.length; i++) {
    if (!/^-{10,}$/.test(lines[i]?.trim() ?? "")) continue;
    const between: string[] = [];
    for (let j = i + 1; j < lines.length && !/^-{10,}$/.test(lines[j]?.trim() ?? ""); j++) {
      if (lines[j]?.trim()) between.push(lines[j]!.trim());
    }
    if (between.length === 1 && /^[A-Za-z0-9]{4,32}$/.test(between[0]!)) return between[0];
  }
  return undefined;
}

/** Go's default time format, `2026-01-02 15:04:05.999999999 -0700 MST`. */
function parseGoTime(value: string): Date | undefined {
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))? ([+-])(\d{2})(\d{2})/.exec(value);
  if (!match) return undefined;
  const [, date, time, fraction = "", sign, hours, minutes] = match;
  const parsed = new Date(`${date}T${time}.${fraction.slice(0, 3).padEnd(3, "0")}${sign}${hours}:${minutes}`);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

/**
 * The newest notification. Null when the file holds none: Authelia makes it
 * empty each time it starts, so an empty one says the notifier writes here.
 * Undefined when there is no file, as with a mail server.
 */
export async function readNotification(path: string): Promise<Notification | null | undefined> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    // One email is about 1.5 KiB. Reading only the last 64 KiB keeps a file
    // grown by some mistake from filling memory, and the newest one is last.
    const { size } = await handle.stat();
    const length = Math.min(size, 64 * 1024);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    return parseNotification(buffer.subarray(0, bytesRead).toString("utf8")) ?? null;
  } finally {
    await handle.close();
  }
}

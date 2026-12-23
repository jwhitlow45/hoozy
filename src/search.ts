import type { AppList } from "./apps.ts";
import type { Person } from "./provider.ts";

/** Longer than any name or address worth typing. */
export const QUERY_MAX = 100;

export function cleanQuery(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").slice(0, QUERY_MAX);
}

/** Lowercase and without accents, so zoe finds Zoë. */
function plain(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Everyone who has every word asked for somewhere in their name, username, email, groups or apps. */
export function search(query: string, people: Person[], apps: AppList): Person[] {
  const words = plain(query).split(" ").filter(Boolean);
  if (words.length === 0) return people;
  return people.filter(({ displayname, username, email, groups }) => {
    const text = plain([displayname, username, email ?? "", ...apps.others(groups), ...apps.of(groups).map((app) => app.name)].join("\n"));
    return words.every((word) => text.includes(word));
  });
}

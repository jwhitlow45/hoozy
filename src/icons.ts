import { type Html, html } from "./html.ts";

/**
 * Line icons on a 16 by 16 grid, drawn in the text's color. They are part of
 * the page's own HTML, because the Content-Security-Policy lets nothing but
 * the stylesheet load. Hidden from screen readers: each sits beside a name
 * that already says what it is.
 */
function icon(shapes: Html): Html {
  return html`<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shapes}</svg>`;
}

export const ICONS = {
  shield: icon(html`<path d="M8 1.75 13 3.5V8c0 3-2.1 5.2-5 6.25C5.1 13.2 3 11 3 8V3.5z"/><path d="m5.75 8 1.6 1.6 2.9-3.1"/>`),
  house: icon(html`<path d="M1.75 7.5 8 2.25l6.25 5.25"/><path d="M3.5 6.25v7.5h9v-7.5"/><path d="M6.5 13.75V10h3v3.75"/>`),
  person: icon(html`<circle cx="8" cy="5" r="2.75"/><path d="M2.75 13.75c.5-2.6 2.6-4 5.25-4s4.75 1.4 5.25 4"/>`),
  people: icon(html`<circle cx="6" cy="5.25" r="2.5"/><path d="M1.5 13.25c.4-2.3 2.2-3.5 4.5-3.5s4.1 1.2 4.5 3.5"/><path d="M10.5 2.95a2.5 2.5 0 0 1 0 4.6"/><path d="M12.4 10.2c1.2.6 1.9 1.6 2.1 3.05"/>`),
  play: icon(html`<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"/><path d="m6.75 5.75 3.75 2.25-3.75 2.25z"/>`),
  picture: icon(html`<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"/><circle cx="5.25" cy="6" r="1"/><path d="m2.25 12 3.5-3.25 2.25 2 2.75-3 3.25 3.5"/>`),
  key: icon(html`<circle cx="5" cy="11" r="2.75"/><path d="m7 9 6.25-6.25"/><path d="m10.75 5.25 2 2"/>`),
  speech: icon(html`<path d="M3.25 2.75h9.5a1.5 1.5 0 0 1 1.5 1.5v5.5a1.5 1.5 0 0 1-1.5 1.5H8l-3.25 2.5v-2.5h-1.5a1.5 1.5 0 0 1-1.5-1.5v-5.5a1.5 1.5 0 0 1 1.5-1.5z"/>`),
  tv: icon(html`<rect x="1.75" y="4.75" width="12.5" height="8.5" rx="1.5"/><path d="m5.25 2 2.75 2.75L10.75 2"/>`),
  film: icon(html`<rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5"/><path d="M5 2.75v10.5M11 2.75v10.5M1.75 8h12.5"/>`),
  music: icon(html`<circle cx="4.25" cy="12" r="2"/><circle cx="11.75" cy="10.5" r="2"/><path d="M6.25 12V3.5l7.5-1.5v8.5"/>`),
  books: icon(html`<path d="M2 2.25h3v11.5H2z"/><path d="M5 4.5h3v9.25H5z"/><path d="m9.5 4.9 2.6-.7 2.4 8.9-2.6.7z"/>`),
  search: icon(html`<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.5 3.5"/>`),
  download: icon(html`<path d="M8 2v7.5"/><path d="M4.75 6.5 8 9.75l3.25-3.25"/><path d="M2.25 11v2.75h11.5V11"/>`),
  car: icon(html`<path d="M1.75 11.5V8.25L3.5 4h9l1.75 4.25v3.25z"/><path d="M1.75 8.25h12.5"/><path d="M4 11.5v1.75M12 11.5v1.75"/>`),
  radio: icon(html`<circle cx="8" cy="8" r="1"/><path d="M5.2 10.8a4 4 0 0 1 0-5.6M10.8 5.2a4 4 0 0 1 0 5.6"/><path d="M3 13A7 7 0 0 1 3 3M13 3a7 7 0 0 1 0 10"/>`),
  cloud: icon(html`<path d="M4.5 12.75a3 3 0 0 1-.4-5.97 4 4 0 0 1 7.75.72 2.65 2.65 0 0 1-.35 5.25z"/>`),
  app: icon(html`<rect x="2" y="2" width="4.75" height="4.75" rx="1.25"/><rect x="9.25" y="2" width="4.75" height="4.75" rx="1.25"/><rect x="2" y="9.25" width="4.75" height="4.75" rx="1.25"/><rect x="9.25" y="9.25" width="4.75" height="4.75" rx="1.25"/>`),
} as const;

export type IconName = keyof typeof ICONS;

/**
 * Group icons by the words in the group's name, first match first, so
 * home-assistant-admins gets the admins' shield. Add a word here to give a
 * new group an icon of its own.
 */
const GROUP_ICONS: readonly (readonly [Html, readonly string[]])[] = [
  [ICONS.shield, ["admin", "admins", "owner", "owners"]],
  [ICONS.person, ["guest", "guests", "visitor", "visitors"]],
  [ICONS.house, ["household", "home", "house", "family"]],
  [ICONS.play, ["media", "movies", "music", "tv", "plex"]],
  [ICONS.picture, ["photo", "photos", "pictures"]],
  [ICONS.key, ["door", "doors", "garage", "gate", "keys"]],
];

export function groupIcon(group: string): Html {
  const words = group.toLowerCase().split(/[\s._-]+/);
  return GROUP_ICONS.find(([, names]) => names.some((name) => words.includes(name)))?.[0] ?? ICONS.people;
}

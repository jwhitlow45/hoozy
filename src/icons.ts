import { type Html, html } from "./html.ts";

/**
 * Line icons on a 16 by 16 grid, drawn in the text's color. They are part of
 * the page's own HTML, so they come with it and take the text's color. Hidden from screen readers: each sits beside a name
 * that already says what it is.
 */
function icon(shapes: Html): Html {
  return html`<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="miter" aria-hidden="true">${shapes}</svg>`;
}

/** For groups and apps, and the names an app in the apps file can ask for. */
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

/** What only the pages themselves use. On an app, most of these would pass for a status or a button. */
export const MARKS = {
  clock: icon(html`<circle cx="8" cy="8" r="6.25"/><path d="M8 4.5V8l2.5 1.75"/>`),
  calendar: icon(html`<rect x="2.25" y="3.25" width="11.5" height="10.5"/><path d="M2.25 6.75h11.5M5.5 1.5v3.25M10.5 1.5v3.25"/>`),
  phone: icon(html`<rect x="4" y="1.75" width="8" height="12.5" rx="1"/><path d="M6.75 11.5h2.5"/>`),
  alert: icon(html`<path d="M8 2.25 14.25 13.5H1.75z"/><path d="M8 6.5v3M8 10.75v1.25"/>`),
  check: icon(html`<path d="m2.25 8.5 3.75 3.75 7.75-8"/>`),
  cross: icon(html`<path d="m3.5 3.5 9 9M12.5 3.5l-9 9"/>`),
  blocked: icon(html`<circle cx="8" cy="8" r="6.25"/><path d="m3.6 3.6 8.8 8.8"/>`),
  lock: icon(html`<rect x="2.75" y="7" width="10.5" height="7"/><path d="M5 7V4.75a3 3 0 0 1 6 0V7"/>`),
  unlocked: icon(html`<rect x="2.75" y="7" width="10.5" height="7"/><path d="M5 7V4.75a3 3 0 0 1 5.75-1.2"/>`),
  pencil: icon(html`<path d="M2.5 13.5v-3l8-8 3 3-8 8z"/><path d="m8.25 4.75 3 3"/>`),
  trash: icon(html`<path d="M2 4.25h12M5.75 4.25V2h4.5v2.25"/><path d="m3.5 4.25.75 9.75h7.5l.75-9.75"/>`),
  plus: icon(html`<path d="M8 2.75v10.5M2.75 8h10.5"/>`),
  newPerson: icon(html`<circle cx="6" cy="5.25" r="2.5"/><path d="M1.5 13.25c.4-2.3 2.2-3.5 4.5-3.5s4.1 1.2 4.5 3.5"/><path d="M12.75 4.25v5M10.25 6.75h5"/>`),
  link: icon(html`<path d="M7.25 4.75 9 3a2.83 2.83 0 0 1 4 4l-1.75 1.75M8.75 11.25 7 13a2.83 2.83 0 0 1-4-4l1.75-1.75M6.25 9.75l3.5-3.5"/>`),
  copy: icon(html`<path d="M5.75 5.75h8v8h-8z"/><path d="M10.25 5.75v-3.5h-8v8h3.5"/>`),
  refresh: icon(html`<path d="M13.5 2.25v4.25H9.25"/><path d="M13.25 6.5A5.75 5.75 0 1 0 13.6 9.5"/>`),
  back: icon(html`<path d="M2.5 2.25v4.25h4.25"/><path d="M2.75 6.5A5.75 5.75 0 1 1 2.4 9.5"/>`),
  history: icon(html`<path d="M2.5 2.25v4.25h4.25"/><path d="M2.75 6.5A5.75 5.75 0 1 1 2.4 9.5"/><path d="M8 5v3.25l2.25 1.25"/>`),
  enter: icon(html`<path d="M9.5 2.25h4.25v11.5H9.5"/><path d="M1.5 8h8M6.5 4.75 9.75 8 6.5 11.25"/>`),
  leave: icon(html`<path d="M6.5 2.25H2.25v11.5H6.5"/><path d="M6 8h8M10.75 4.75 14 8l-3.25 3.25"/>`),
  sliders: icon(html`<path d="M1.5 4.75h6.25M12.25 4.75h2.25M1.5 11.25h2.25M8.25 11.25h6.25"/><circle cx="10" cy="4.75" r="2.25"/><circle cx="6" cy="11.25" r="2.25"/>`),
} as const;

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

/** For each kind of change in the log (see actions.ts). A kind missing here gets a pencil, as for any other edit. */
const ACTION_ICONS: Record<string, Html> = {
  "sign-in": MARKS.enter,
  "sign-in-refused": MARKS.alert,
  "sign-out": MARKS.leave,
  add: MARKS.newPerson,
  admin: ICONS.shield,
  "not-admin": ICONS.shield,
  apps: ICONS.app,
  "last-day": MARKS.calendar,
  "no-last-day": MARKS.calendar,
  ended: MARKS.blocked,
  "not-ended": MARKS.calendar,
  "set-password": MARKS.lock,
  "temporary-password": MARKS.lock,
  "sign-in-link": MARKS.link,
  disable: MARKS.blocked,
  enable: MARKS.check,
  delete: MARKS.trash,
  "delete-passkey": ICONS.key,
  "delete-passkeys": ICONS.key,
  "delete-totp": MARKS.phone,
  "delete-factor": ICONS.shield,
  restore: MARKS.back,
  "lift-ban": MARKS.unlocked,
};

export function actionIcon(action: string): Html {
  return ACTION_ICONS[action] ?? MARKS.pencil;
}

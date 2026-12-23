import { type Html, html } from "./html.ts";

/** The app's own name: in the header, page titles, alerts, and under its icon on a home screen. */
export const APP_NAME = "Hoozy";

const BLUE = "#2f5bd3";

/** The owl on its tile. A home screen rounds the corners itself, so its picture needs square ones. */
function owl(corner: number): Html {
  return html`<svg class="logo" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="${corner}" fill="${BLUE}"/><path d="M5.5 6.4c0-1 1.1-1.6 1.95-1.05L11.3 7.7a15 15 0 0 1 9.4 0l3.85-2.35c.85-.55 1.95.05 1.95 1.05V17.5a10.5 10.5 0 0 1-21 0z" fill="#fff"/><g fill="${BLUE}"><circle cx="11.25" cy="14.75" r="4.5"/><circle cx="20.75" cy="14.75" r="4.5"/></g><g fill="#fff"><circle cx="12" cy="14.25" r="1.7"/><circle cx="20" cy="14.25" r="1.7"/></g><path d="M14.5 19.5h3L16 22.7z" fill="#ffc94d" stroke="#ffc94d" stroke-linejoin="round"/></svg>`;
}

/** In the header, as the favicon, and in the README through docs/icon.svg. `pnpm icon` draws the files again after a change here. */
export const LOGO = owl(7.5);

/** What src/icon.png is drawn from, for a phone's home screen. */
export const HOME_SCREEN_LOGO = owl(0);

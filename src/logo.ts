import { type Html, html } from "./html.ts";

/** The app's own name: in the header, page titles, alerts, and under its icon on a home screen. */
export const APP_NAME = "Hoozy";

/** Behind the owl everywhere: its tile, the header (--bar in style.css), and the browser's own bar on a phone. */
export const VIOLET = "#35108a";

/** A shield with ears, points rounded by a hair. The eyes and beak are holes, so whatever is behind the owl shows in them. */
const OWL = html`<g fill="#ff8126"><path fill-rule="evenodd" d="M5 6.01A0.65 0.65 0 0 1 5.92 5.42L15.73 9.88A0.65 0.65 0 0 0 16.27 9.88L26.08 5.42A0.65 0.65 0 0 1 27 6.01L27 18.2A0.65 0.65 0 0 1 26.77 18.69L16.42 27.63A0.65 0.65 0 0 1 15.58 27.63L5.23 18.69A0.65 0.65 0 0 1 5 18.2zM15.75 17.87A0.3 0.3 0 0 1 16.25 17.87L17.9 20.36A0.3 0.3 0 0 1 17.92 20.66L16.27 23.96A0.3 0.3 0 0 1 15.73 23.96L14.08 20.66A0.3 0.3 0 0 1 14.1 20.36zM6.6 15.5a4.3 4.3 0 1 0 8.6 0a4.3 4.3 0 1 0-8.6 0zM16.8 15.5a4.3 4.3 0 1 0 8.6 0a4.3 4.3 0 1 0-8.6 0z"/><circle cx="10.9" cy="15.5" r="1.6"/><circle cx="21.1" cy="15.5" r="1.6"/></g>`;

/** The owl alone, for the header. The box is the owl's own outline, so its edge stands on the text line. */
export const LOGO = html`<svg class="logo" viewBox="5 5.35 22 22.45" aria-hidden="true">${OWL}</svg>`;

function tile(corner: number): Html {
  return html`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="${corner}" fill="${VIOLET}"/>${OWL}</svg>`;
}

/** The favicon, and the README's icon through docs/icon.svg. `pnpm icon` draws the files again after a change here. */
export const ICON = tile(2.5);

/** What src/icon.png is drawn from. A home screen rounds the corners itself, so its picture needs square ones. */
export const HOME_SCREEN_ICON = tile(0);

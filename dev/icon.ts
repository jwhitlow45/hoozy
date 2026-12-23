import { writeFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { HOME_SCREEN_ICON, ICON } from "../src/logo.ts";

/*
 * Draws the icon's two files from src/logo.ts: docs/icon.svg for the README,
 * and src/icon.png for a phone's home screen, which takes no SVG.
 */
writeFileSync(new URL("../docs/icon.svg", import.meta.url), `${ICON}\n`);

const SIZE = 180;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: SIZE, height: SIZE } });
await page.setContent(`<style>body { margin: 0 } svg { display: block }</style>${HOME_SCREEN_ICON}`);
await page.screenshot({ path: new URL("../src/icon.png", import.meta.url).pathname });
await browser.close();

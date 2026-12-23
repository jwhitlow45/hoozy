import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, webkit, type Browser, type BrowserType, type Page } from "playwright-core";

/**
 * Renders every page against the development server and measures its
 * layout with bounding boxes: overflow, tap sizes, the shared text lines,
 * the gaps between blocks, centring and baselines.
 *
 * Every width is measured in both engines, light and dark. Screenshots are
 * taken in one engine per width and scheme, alternating, so each width is
 * seen in Chromium and WebKit and in both schemes without doubling the
 * pictures to look through. Each run writes to a new folder, and a file
 * that already exists is never written over.
 */

if (process.env.NODE_ENV !== "test") {
  console.error("dev/screenshots.ts runs only with NODE_ENV=test");
  process.exit(1);
}

const OUT_ROOT = process.env.SCREENSHOTS_DIR ?? new URL("../.data/screenshots", import.meta.url).pathname;
// One new folder per run, never one that already exists.
const run = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
let out = join(OUT_ROOT, run);
for (let n = 2; existsSync(out); n++) out = join(OUT_ROOT, `${run}-${n}`);
mkdirSync(out, { recursive: true });

/**
 * Each image is cut into tiles of this many CSS pixels, so a long page can be
 * looked at full size. A page never ends above the screen's bottom edge, so a
 * screen taller than this is one tile, not a tile and a strip of background.
 */
const TILE = 1000;
const LONG = "maximilian.alexander-longname_x";

interface Variant {
  name: string;
  browser: BrowserType;
  width: number;
  height: number;
  scheme: "light" | "dark";
  bigText: boolean;
  shots: boolean;
}

const SIZES = [
  { width: 390, height: 844 },
  { width: 320, height: 568 },
  { width: 768, height: 1024 },
  { width: 1280, height: 800 },
  { width: 844, height: 390 },
  { width: 480, height: 320 },
];
const ENGINES = [
  { name: "chromium", browser: chromium },
  { name: "webkit", browser: webkit },
];

/** Part of a variant's name, such as 390 or webkit-320-dark, to run only those. */
const only = process.argv[2] ?? "";
const VARIANTS: Variant[] = [];
for (const [s, size] of SIZES.entries()) {
  for (const [c, scheme] of (["light", "dark"] as const).entries()) {
    for (const [e, engine] of ENGINES.entries()) {
      VARIANTS.push({ name: `${engine.name}-${size.width}-${scheme}`, browser: engine.browser, ...size, scheme, bigText: false, shots: (s + c) % 2 === e });
    }
  }
}
for (const [e, engine] of ENGINES.entries()) {
  VARIANTS.push({ name: `${engine.name}-320-light-200text`, browser: engine.browser, width: 320, height: 568, scheme: "light", bigText: true, shots: e === 0 });
}

VARIANTS.splice(0, Infinity, ...VARIANTS.filter(({ name }) => name.includes(only)));

function save(name: string, data: Buffer): string {
  let path = join(out, `${name}.png`);
  for (let n = 2; existsSync(path); n++) path = join(out, `${name}-${n}.png`);
  writeFileSync(path, data, { flag: "wx" });
  return path;
}

async function startServer(port: number, env: Record<string, string> = {}): Promise<() => void> {
  const child = spawn(process.execPath, [new URL("./main.ts", import.meta.url).pathname], { env: { ...process.env, DEV_PORT: String(port), ...env }, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("listening")) resolve();
    });
    child.on("exit", (code) => reject(new Error(`dev server exited with ${code}`)));
  });
  return () => child.kill();
}

interface Measured {
  problems: string[];
  /** Distances between blocks, by kind. */
  gaps: Record<string, number[]>;
  /** How far each thing sits from the line it belongs on. Zero is on the line. */
  offsets: Record<string, number[]>;
  height: number;
}

/**
 * Layout checks, run in the page. Every number is CSS pixels.
 *
 * The page has one text column: everything that reads as text, page titles
 * and card contents alike, or the icon before it, starts on its left line and ends on its right
 * line, --card-inset inside the column's edges. Only boxes that hold text of
 * their own, cards and notices, reach the column's edges. Inside a field,
 * button, badge or code block the text starts --space-3 from the box's
 * outer edge. A chip's icon starts --space-2 in, and its text ends
 * --space-3 from the other side.
 */
function measure(): Measured {
  const round = (n: number) => Math.round(n * 100) / 100;
  const problems: string[] = [];
  const gaps: Record<string, number[]> = {};
  const offsets: Record<string, number[]> = {};
  const doc = document.documentElement;
  const result = (): Measured => ({ problems: [...new Set(problems)], gaps, offsets, height: doc.scrollHeight });

  // The spacing scale in pixels at the current text size.
  const probe = document.createElement("div");
  probe.style.cssText = "position:absolute;visibility:hidden;top:0;left:0;height:0";
  document.body.append(probe);
  const token = (name: string) => {
    probe.style.width = `var(${name})`;
    return probe.getBoundingClientRect().width;
  };
  const [S1, S2, S3, S4, S5] = ["--space-1", "--space-2", "--space-3", "--space-4", "--space-5"].map(token) as [number, number, number, number, number];
  // Equal to --space-4 except on a narrow screen with large text.
  const inset = token("--card-inset");
  probe.remove();

  const box = (el: Element) => el.getBoundingClientRect();
  const shown = (el: Element) => box(el).width > 0 && box(el).height > 0;
  const length = (el: Element, property: string, pseudo?: string) => parseFloat(getComputedStyle(el, pseudo).getPropertyValue(property)) || 0;
  const centre = (b: { top: number; bottom: number }) => (b.top + b.bottom) / 2;
  const describe = (el: Element) => {
    const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 24);
    return `${el.tagName.toLowerCase()}${el.classList.length ? `.${[...el.classList].join(".")}` : ""}${text ? ` "${text}"` : ""}`;
  };
  const note = (map: Record<string, number[]>, key: string, value: number) => {
    (map[key] ??= []).push(round(value));
  };
  /** Records how far `actual` is from `expected`, and flags it past half a pixel. */
  const on = (check: string, actual: number | undefined, expected: number, el?: Element) => {
    if (actual === undefined || Number.isNaN(actual)) return;
    note(offsets, check, actual - expected);
    if (Math.abs(actual - expected) > 0.5) problems.push(`${check}: ${el ? describe(el) : ""} at ${round(actual)}, wants ${round(expected)} (${round(actual - expected)})`);
  };
  const gap = (kind: string, value: number, expected: number, el?: Element) => {
    note(gaps, kind, value);
    if (Math.abs(value - expected) > 0.5) problems.push(`gap ${kind}: ${el ? describe(el) : ""} is ${round(value)}, wants ${round(expected)}`);
  };

  /** The visible text of an element: one entry per text node, with a box per line. */
  const texts = (el: Element) => {
    const found: { node: Text; rects: DOMRect[] }[] = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!(node as Text).data.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0.1);
      if (rects.length > 0) found.push({ node: node as Text, rects });
    }
    return found;
  };
  const textLeft = (el: Element) => {
    const all = texts(el).flatMap((t) => t.rects.map((r) => r.left));
    return all.length > 0 ? Math.min(...all) : undefined;
  };
  /** Where something starts: at its icon, if it has one before its words. */
  const startOf = (el: Element) => {
    const icon = [...el.querySelectorAll(".icon")].find(shown);
    return icon ? box(icon).left : textLeft(el);
  };
  /** Where a row's words start: after the row's icon, if it has one. */
  const wordsAt = (el: Element, start: number) => {
    const icon = el.closest(".marked")?.querySelector(":scope > .icon");
    return icon ? start + box(icon).width + S2 : start;
  };
  const textRight = (el: Element) => {
    const all = texts(el).flatMap((t) => t.rects.map((r) => r.right));
    return all.length > 0 ? Math.max(...all) : undefined;
  };

  // A glyph's side bearing: from where the pen starts to where its ink
  // starts. Found by drawing it four times over and finding its first
  // inked column, because WebKit's measureText reports no bounding box.
  const sheet = document.createElement("canvas");
  sheet.width = 512;
  sheet.height = 512;
  const pen = sheet.getContext("2d", { willReadFrequently: true })!;
  const bearings = new Map<string, number>();
  const bearing = (letter: string, font: string) => {
    const key = `${letter}|${font}`;
    let found = bearings.get(key);
    if (found === undefined) {
      const scale = 4;
      const origin = 10;
      pen.setTransform(1, 0, 0, 1, 0, 0);
      pen.clearRect(0, 0, sheet.width, sheet.height);
      pen.setTransform(scale, 0, 0, scale, 0, 0);
      pen.font = font;
      pen.textBaseline = "middle";
      pen.fillText(letter, origin, sheet.height / scale / 2);
      const pixels = pen.getImageData(0, 0, sheet.width, sheet.height).data;
      found = Number.NaN;
      scan: for (let x = 0; x < sheet.width; x++) {
        for (let y = 0; y < sheet.height; y++) {
          if (pixels[(y * sheet.width + x) * 4 + 3]! > 32) {
            found = x / scale - origin;
            break scan;
          }
        }
      }
      bearings.set(key, found);
    }
    return found;
  };
  const fontOf = (el: Element) => {
    const css = getComputedStyle(el);
    return `${css.fontStyle} ${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
  };
  /** Where an element's first letter starts inking, and which letter that is. */
  const ink = (el: Element) => {
    const first = texts(el)[0];
    if (!first) return undefined;
    const letter = first.node.data.trim()[0]!;
    return { x: first.rects[0]!.left + bearing(letter, fontOf(first.node.parentElement!)), letter, text: first };
  };
  const scale = parseFloat(getComputedStyle(doc).fontSize) / 16;

  // A text box's top plus the font's ascent is its baseline.
  const ascents = new Map<string, number>();
  const baseline = (t: { node: Text; rects: DOMRect[] }) => {
    const css = getComputedStyle(t.node.parentElement!);
    const font = `${css.fontStyle} ${css.fontWeight} ${css.fontSize}/${css.lineHeight} ${css.fontFamily}`;
    let ascent = ascents.get(font);
    if (ascent === undefined) {
      const host = document.createElement("div");
      host.style.cssText = "position:absolute;visibility:hidden;top:0;left:0;white-space:nowrap";
      host.style.font = font;
      host.append("Hx");
      const mark = document.createElement("span");
      mark.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
      host.append(mark);
      document.body.append(host);
      const range = document.createRange();
      range.selectNodeContents(host.firstChild!);
      ascent = mark.getBoundingClientRect().top - range.getClientRects()[0]!.top;
      host.remove();
      ascents.set(font, ascent);
    }
    return t.rects[0]!.top + ascent;
  };

  /**
   * The middle of a capital letter, which is where a line of text looks
   * centred. Box positions alone miss it. Chromium paints a line of text on
   * a whole pixel, whatever position it reports.
   */
  const lettersMiddle = (el: Element) => {
    const text = texts(el)[0]!;
    pen.font = fontOf(text.node.parentElement!);
    pen.textBaseline = "alphabetic";
    const line = navigator.userAgent.includes("Chrome") ? Math.round(baseline(text)) : baseline(text);
    return line - pen.measureText("H").actualBoundingBoxAscent / 2;
  };

  /** Elements grouped into the lines they wrap onto. */
  const byLine = <T extends Element>(els: T[]) => {
    const lines: T[][] = [];
    for (const el of els) {
      const last = lines.at(-1);
      if (last && box(el).top < box(last[0]!).bottom - 1) last.push(el);
      else lines.push([el]);
    }
    return lines;
  };

  /** A tap-sized link's box less the padding that makes it tap-sized, which its negative margin takes back out of the flow. */
  const flow = (el: Element) => {
    const b = box(el);
    if (!el.matches(".back, .go")) return { top: b.top, bottom: b.bottom };
    return { top: b.top + length(el, "padding-top"), bottom: b.bottom - length(el, "padding-bottom") };
  };

  if (doc.scrollWidth > doc.clientWidth) problems.push(`page scrolls sideways: ${doc.scrollWidth} > ${doc.clientWidth}`);
  const page = document.querySelector("main.page");
  // A plain-text answer, such as a refused form post, has no page around it.
  if (!page) {
    problems.push(`no page, only: ${(document.body.textContent ?? "").trim().slice(0, 80)}`);
    return result();
  }
  const columnLeft = box(page).left + length(page, "padding-left");
  const columnRight = box(page).right - length(page, "padding-right");
  const left = columnLeft + inset;
  const right = columnRight - inset;

  // ------------------------------------------------------------ the header
  const brand = document.querySelector(".bar .brand");
  const signOut = document.querySelector(".bar-end form .button");
  const refresh = document.querySelector(".bar-end > a");
  const logo = document.querySelector(".bar .logo");
  if (logo) on("left line: header logo", box(logo).left, left, logo);
  if (brand && logo) on("centred: header logo", centre(box(logo)), centre(box(brand)), logo);
  const links = [...document.querySelectorAll(".nav a")].filter(shown);
  for (const [i, line] of byLine(links).entries()) {
    const beside = i === 0 && brand && box(line[0]!).top < box(brand).bottom && box(line[0]!).left > box(brand).right;
    if (!beside) on("left line: header links", startOf(line[0]!), left, line[0]);
    else for (const link of line) on("centred: header links", centre(box(link)), centre(box(brand)), link);
    const shared = matchMedia("(20rem <= width < 30rem)").matches;
    if (shared) on("right line: header links", box(line.at(-1)!).right, right, line.at(-1));
    const space = shared && line.length > 1 ? box(line[1]!).left - box(line[0]!).right : matchMedia("(width >= 40rem)").matches ? S3 : S5;
    if (space < S2) problems.push(`header links are only ${round(space)} apart`);
    for (let j = 1; j < line.length; j++) gap("between header links", box(line[j]!).left - box(line[j - 1]!).right, space, line[j]);
  }
  if (signOut) on("right line: sign out", textRight(signOut), right, signOut);
  if (refresh && signOut) on("centred: refresh", centre(box(refresh)), centre(box(signOut)), refresh);
  if (brand && signOut && box(signOut).top < box(brand).bottom) on("centred: header", centre(box(signOut)), centre(box(brand)), signOut);

  // ------------------------------------------------------------ the page around the cards
  const tip = (chevron: Element | null, host: Element, side: "left" | "right") => {
    if (chevron) return side === "left" ? box(chevron).left : box(chevron).right;
    // Drawn by a pseudo-element: a square turned 45 degrees, so its tip
    // sticks out past its unturned box by half the difference in width.
    const pseudo = side === "left" ? "::before" : "::after";
    const size = length(host, "width", pseudo);
    const bleed = (size * Math.SQRT2 - size) / 2;
    const b = box(host);
    if (side === "left") return b.left + length(host, "padding-left") + length(host, "text-indent") + length(host, "margin-left", pseudo) - bleed;
    return b.right - length(host, "padding-right") - length(host, "margin-right", pseudo) + bleed;
  };

  const title = (h1: Element) => on("left line: page title", textLeft(h1), left, h1);

  const blocks = [...page.children, ...page.querySelectorAll(":scope > .section > *")].filter(shown);
  for (const el of blocks) {
    if (el.matches(".section")) continue;
    if (el.matches(".card, .notice")) {
      on("box edge: card left", box(el).left, columnLeft, el);
      on("box edge: card right", box(el).right, columnRight, el);
      if (el.matches(".notice")) on("left line: notice icon", startOf(el), left, el);
    } else if (el.matches(".back")) {
      on("left line: back link", tip(el.querySelector(".chevron"), el, "left"), left, el);
      const lines = texts(el).flatMap((t) => t.rects);
      for (const line of lines.slice(1)) on("left line: back link wrapped", line.left, lines[0]!.left, el);
    } else if (el.matches("h1")) {
      title(el);
    } else if (el.matches(".heading")) {
      const h1 = el.querySelector("h1");
      if (h1) title(h1);
      for (const row of el.querySelectorAll(".dots")) on("left line: page subtitle", textLeft(row), left, row);
    } else if (el.matches(".title-row")) {
      const h1 = el.querySelector("h1");
      const button = el.querySelector(".button");
      if (h1) title(h1);
      if (h1 && button) {
        if (box(button).top < box(h1).bottom) {
          on("right line: title button", box(button).right, right, button);
          on("centred: title button", centre(box(button)), centre(box(h1)), button);
        } else {
          on("left line: title button", box(button).left, left, button);
        }
      }
    } else if (el.matches(".search")) {
      const line = byLine([...el.children].filter(shown))[0]!;
      on("left line: search field", box(line[0]!).left, left, el);
      const last = line.at(-1)!;
      on("right line: search", last.matches(".quiet") ? textRight(last) : box(last).right, right, last);
      for (let i = 1; i < line.length; i++) gap("search field and buttons", box(line[i]!).left - box(line[i - 1]!).right, S2, line[i]);
      for (const part of line) on("centred: search", centre(box(part)), centre(box(line[0]!)), part);
    } else {
      on("left line: page text", textLeft(el), left, el);
    }
  }

  // A page title's first letter against the text in the card below it. A
  // title is larger and bolder, so its side bearing could push its ink off
  // the line. The test is whether its first letter inks where the same
  // letter would in that card's text. Different letters ink at different
  // places by design (a J sits nearer its edge than a P), so the distance
  // to the card's own first letter is recorded but not judged.
  for (const h1 of page.querySelectorAll("h1")) {
    const card = [...page.querySelectorAll(".card")].find((c) => box(c).top > box(h1).bottom);
    const titleInk = ink(h1);
    const cardInk = card ? ink(card) : undefined;
    if (!titleInk || !cardInk) continue;
    const same = left + bearing(titleInk.letter, fontOf(cardInk.text.node.parentElement!));
    note(offsets, "ink: title's first letter from the line", titleInk.x - left);
    note(offsets, "ink: title less card's first letter", titleInk.x - cardInk.x);
    note(offsets, "ink: title less same letter in card text", titleInk.x - same);
    // Half a pixel at normal size, scaled with the text.
    if (Math.abs(titleInk.x - same) > 0.5 * scale) problems.push(`ink: "${titleInk.letter}" of ${describe(h1)} inks at ${round(titleInk.x)}, card text would ink it at ${round(same)}`);
  }

  // Gaps between the page's blocks. A title row is measured from its
  // heading, not from the taller button that hangs beside it, unless the
  // button has wrapped below the heading.
  const flowOf = (el: Element) => {
    const h1 = el.matches(".title-row") ? el.querySelector("h1") : null;
    if (!h1) return flow(el);
    const button = el.querySelector(".button");
    const wrapped = button && box(button).top >= box(h1).bottom;
    return { top: box(h1).top, bottom: wrapped ? box(button).bottom : box(h1).bottom };
  };
  for (const container of [page, ...page.querySelectorAll(":scope > .section")]) {
    const kids = [...container.children].filter(shown);
    for (let i = 1; i < kids.length; i++) {
      const before = kids[i - 1]!;
      const kind = before.matches(".back") ? "back link to title" : before.matches("h1, .heading, .title-row") ? "title to content" : "between blocks";
      // A back link is a step closer to its title, to even the ink gaps above and below the title.
      gap(kind, flowOf(kids[i]!).top - flowOf(before).bottom, kind === "back link to title" ? S4 : S5, kids[i]);
    }
  }

  // ------------------------------------------------------------ inside cards
  const insetOf = (el: Element) => length(el, "padding-left") + length(el, "border-left-width");
  for (const el of document.querySelectorAll(".button, input[type=text], input[type=email], input[type=password], input[type=date], input[type=search], .badge, .secret")) {
    if (!shown(el)) continue;
    const kind = el.matches(".button") ? "button" : el.matches("input") ? "field" : el.matches(".secret") ? "code block" : "badge";
    on(`inset: ${kind} text`, insetOf(el), S3, el);
    if (el.matches(".badge, .secret")) on(`inset: ${kind} text`, length(el, "padding-right") + length(el, "border-right-width"), S3, el);
  }
  for (const chip of document.querySelectorAll(".chip")) {
    if (!shown(chip)) continue;
    const icon = box(chip.querySelector(".icon")!);
    const name = chip.querySelector(".token")!;
    on("inset: chip icon", icon.left - box(chip).left, S2, chip);
    on("inset: chip text", box(chip).right - box(name).right, S3, chip);
    gap("chip icon to text", box(name).left - icon.right, S1, chip);
    const line = texts(name)[0]!.rects[0]!;
    on("centred: chip icon", centre(icon), (line.top + line.bottom) / 2, chip);
  }

  for (const card of document.querySelectorAll(".card")) {
    if (!shown(card)) continue;
    const edge = box(card);
    const cardLeft = edge.left + inset;
    const cardRight = edge.right - inset;

    // From the card's outer edge to the first and last things in it.
    const inner = card.matches(".rows") ? [...card.querySelectorAll(".row > .row-name, .row-text")] : [...card.children].filter((k) => shown(k) && !k.matches("input[type=hidden]"));
    if (inner.length > 0) {
      gap("card edge to content", flow(inner[0]!).top - edge.top, S4, card);
      gap("card edge to content", edge.bottom - flow(inner.at(-1)!).bottom, S4, card);
    }
    if (!card.matches(".rows")) {
      for (let i = 1; i < inner.length; i++) {
        const before = inner[i - 1]!;
        const kind = before.matches("h2") ? "card title to body" : card.matches(".stack") ? "between fields" : "card blocks";
        gap(kind, flow(inner[i]!).top - flow(before).bottom, S4, inner[i]);
      }
    }

    const textual = card.querySelectorAll("h2, :scope > p:not(.secret), .item-title, .item-text > span:not(.dots), .item > .meta, .row-name, .field > label, .field > .help, .field > .field-error, legend, .facts dt, .go");
    for (const el of new Set(textual)) if (shown(el) && !el.closest(".picker, .icon ~ .row-text")) on("left line: card text", textLeft(el), wordsAt(el, cardLeft), el);
    for (const fact of card.querySelectorAll(".fact")) on("left line: card text", startOf(fact), cardLeft, fact);
    for (const row of card.querySelectorAll(".dots, .counts")) {
      for (const line of byLine([...row.children].filter(shown))) on("left line: card text", startOf(line[0]!), wordsAt(row, cardLeft), line[0]);
    }
    for (const mark of card.querySelectorAll(".marked > .icon")) {
      const line = texts(mark.nextElementSibling!)[0]!.rects[0]!;
      on("left line: row mark", box(mark).left, cardLeft, mark);
      on("centred: row mark", centre(box(mark)), (line.top + line.bottom) / 2, mark);
    }
    for (const icon of card.querySelectorAll(".fact > .icon, .count > .icon")) {
      const line = texts(icon.parentElement!)[0]!.rects[0]!;
      on("centred: fact icon", centre(box(icon)), (line.top + line.bottom) / 2, icon);
    }

    // Labels and values: stacked on a phone, side by side on a wider screen.
    for (const pair of card.querySelectorAll(".facts > div")) {
      const dt = pair.querySelector("dt")!;
      const dd = pair.querySelector("dd")!;
      const stacked = box(dd).top >= box(dt).bottom - 1;
      const valueLeft = stacked ? cardLeft : box(dd).left;
      if (!stacked) note(offsets, "value column", box(dd).left - cardLeft);
      const chips = dd.querySelector(".chips");
      if (!chips) on("left line: card text", textLeft(dd), valueLeft, dd);
      if (!stacked) {
        const label = texts(dt)[0];
        const value = texts(chips ?? dd)[0];
        if (label && value) on("baseline: label and value", baseline(value), baseline(label), dd);
      }
    }

    for (const field of card.querySelectorAll("input:not([type=hidden]), .picker")) {
      if (!shown(field) || field.parentElement!.closest(".picker")) continue;
      on("left line: field box", box(field).left, cardLeft, field);
      if (!field.matches("[type=radio], [type=checkbox]")) on("right line: field box", box(field).right, cardRight, field);
    }
    for (const block of card.querySelectorAll(".secret")) {
      on("left line: code block", box(block).left, cardLeft, block);
      const copy = block.nextElementSibling!;
      on("right line: code block", box(copy).right, cardRight, copy);
      if (box(copy).top > box(block).bottom - 1) on("right line: code block", box(block).right, cardRight, block);
    }
    for (const copy of card.querySelectorAll(".copy")) {
      const value = copy.previousElementSibling!;
      const below = box(copy).top > box(value).bottom - 1;
      if (below) gap("copy button below", box(copy).top - box(value).bottom, S2, copy);
      else gap("copy button beside", box(copy).left - box(value).right, S3, copy);
      if (below) on("left line: button box", box(copy).left, cardLeft, copy);
      else on("centred: copy button", centre(box(copy)), centre(box(value)), copy);
    }

    for (const row of card.querySelectorAll(".actions")) {
      const lines = byLine([...row.querySelectorAll(".button")].filter(shown));
      for (const [i, line] of lines.entries()) {
        on("left line: button box", box(line[0]!).left, cardLeft, line[0]);
        for (let j = 1; j < line.length; j++) gap("buttons side by side", box(line[j]!).left - box(line[j - 1]!).right, S2, line[j]);
        if (i > 0) gap("stacked buttons", box(line[0]!).top - Math.max(...lines[i - 1]!.map((b) => box(b).bottom)), S2, line[0]);
      }
    }

    for (const list of card.querySelectorAll(".chips")) {
      const dd = list.closest("dd");
      const start = dd && box(dd).top < box(dd.previousElementSibling!).bottom - 1 ? box(dd).left : cardLeft;
      const lines = byLine([...list.children].filter(shown));
      for (const [i, line] of lines.entries()) {
        on("left line: chip box", box(line[0]!).left, start, line[0]);
        for (let j = 1; j < line.length; j++) gap("between chips", box(line[j]!).left - box(line[j - 1]!).right, S2, line[j]);
        if (i > 0) gap("between chips", box(line[0]!).top - box(lines[i - 1]![0]!).bottom, S2, line[0]);
      }
    }

    // A row's own button: on the right line and centred on the row's text,
    // or, when it wraps, on the left line just under the text.
    for (const item of card.querySelectorAll(".item")) {
      const text = item.querySelector(".item-text");
      const button = item.querySelector(":scope > .button, :scope > form > .button");
      if (!text || !button || !shown(button)) continue;
      if (box(button).top < box(text).bottom - 1) {
        on("right line: row button", box(button).right, cardRight, button);
        on("centred: row button", centre(box(button)), centre(box(text)), button);
      } else {
        on("left line: row button", box(button).left, cardLeft, button);
        gap("text to wrapped button", box(button).top - box(text).bottom, S2, button);
      }
    }
    for (const row of card.querySelectorAll(".row")) {
      const text = row.querySelector(".row-text")!;
      const icon = row.querySelector(":scope > .icon");
      if (icon) {
        on("left line: row icon", box(icon).left, cardLeft, row);
        gap("row icon to text", box(text).left - box(icon).right, S3, row);
        on("centred: row icon", centre(box(icon)), centre(box(text)), row);
      }
      const chevron = row.querySelector(".chevron");
      const [app, reach] = text.matches(".line") ? [...text.children] : [];
      if (app && reach && box(reach).top < box(app).bottom - 1) {
        on("right line: row fact", box(reach).right, box(text).right, row);
        on("middle of the letters: row name and fact", lettersMiddle(reach), lettersMiddle(app), row);
      }
      on("right line: chevron tip", tip(chevron, row, "right"), cardRight, row);
      const badges = row.querySelector(".badges");
      const name = row.querySelector(".name");
      if (badges && name && box(badges).top < box(name).bottom) on("as far from the edge: name and badge", box(row).right - box(badges).right, textLeft(name)! - box(row).left, row);
      on("centred: chevron", chevron ? centre(box(chevron)) : centre(box(row)), centre(box(text)), row);
    }

    // Rows split by a line: the same space above the line as below it.
    for (const list of card.querySelectorAll(".list, .rows")) {
      const rows = [...list.children].filter(shown);
      const content = (row: Element) => {
        const parts = [...row.querySelectorAll(".item-text, .row > .row-name, .row-text, :scope > .button, :scope > form > .button, :scope > .meta")].filter(shown).map(box);
        return { top: Math.min(...parts.map((p) => p.top)), bottom: Math.max(...parts.map((p) => p.bottom)) };
      };
      for (let i = 1; i < rows.length; i++) {
        const line = box(rows[i]!).top;
        gap("row text to divider", line - content(rows[i - 1]!).bottom, S3, rows[i]);
        gap("row text to divider", content(rows[i]!).top - (line + length(rows[i]!, "border-top-width")), S3, rows[i]);
      }
    }
  }

  // ------------------------------------------------------------ dropdowns
  for (const picker of document.querySelectorAll(".picker")) {
    const edge = box(picker);
    const open = picker.querySelector("details")!.open;
    const options = [...picker.querySelectorAll(".option")].filter(shown);
    on("right line: dropdown chevron", box(picker.querySelector(".chevron")!).right, edge.right - S3, picker);
    if (open) {
      on("inset: dropdown text", textLeft(picker.querySelector(".picker-label")!), edge.left + S3, picker);
      for (const option of options) {
        const line = texts(option.querySelector(".token")!)[0]!.rects[0]!;
        on("centred: option", centre(box(option.querySelector("input")!)), (line.top + line.bottom) / 2, option);
        on("centred: option", centre(box(option.querySelector(".icon")!)), (line.top + line.bottom) / 2, option);
      }
    } else if (options.length > 0) {
      on("inset: dropdown chip", box(options[0]!).left, edge.left + S2, picker);
      const chevron = box(picker.querySelector(".chevron")!);
      if (options.some((option) => box(option).right > chevron.left && box(option).bottom > chevron.top && box(option).top < chevron.bottom)) problems.push(`${describe(picker)} chips run under its chevron`);
    }
  }

  // ------------------------------------------------------------ forms
  for (const field of document.querySelectorAll(".field")) {
    const parts = [...field.children].filter(shown);
    for (let i = 1; i < parts.length; i++) gap("label, help, field and error", box(parts[i]!).top - box(parts[i - 1]!).bottom, S1, parts[i]);
  }
  for (const set of document.querySelectorAll("fieldset")) {
    const choices = [...set.querySelectorAll(".choice")].filter(shown);
    // A choice's text, without the padding that makes its target tap-sized.
    const textOf = (el: Element) => ({ top: box(el).top + length(el, "padding-top"), bottom: box(el).bottom - length(el, "padding-bottom") });
    const legend = set.querySelector("legend");
    // The name of a card's only field is the card's title, and looks like the other cards' titles.
    const title = legend?.querySelector("h2");
    const alone = set.parentElement!.matches(".card") && !set.parentElement!.querySelector(":scope > .field") && set.parentElement!.querySelectorAll(":scope > fieldset").length === 1;
    if (legend && alone && !title) problems.push(`${describe(legend)} names the whole card but is not its title`);
    if (legend && choices[0]) gap(title ? "card title to body" : "label, help, field and error", textOf(choices[0]).top - box(legend).bottom, title ? S4 : S1, choices[0]);
    for (let i = 1; i < choices.length; i++) gap("between choices", box(choices[i]!).top - box(choices[i - 1]!).bottom, S1, choices[i]);
    const typed = set.querySelector(".typed");
    const firstTyped = typed && [...typed.children].find(shown);
    if (firstTyped && choices.length > 0) gap("between fields", box(firstTyped).top - textOf(choices.at(-1)!).bottom, S4, firstTyped);
    if (typed) {
      const fields = [...typed.children].filter(shown);
      for (let i = 1; i < fields.length; i++) gap("between fields", box(fields[i]!).top - box(fields[i - 1]!).bottom, S4, fields[i]);
    }
  }

  // ------------------------------------------------------------ baselines
  const places = [...document.querySelectorAll(".counts")].map((counts) => [...counts.children].map((count) => box(count).left));
  for (const [i, lefts] of places.entries()) for (const [n, left] of lefts.entries()) on("same place: counts", left, places[0]![n]!, document.querySelectorAll(".counts")[i]!);
  for (const row of document.querySelectorAll(".dots, .counts")) {
    for (const line of byLine([...row.children].filter(shown))) {
      const first = texts(line[0]!)[0];
      if (!first) continue;
      for (const fact of line.slice(1)) {
        const text = texts(fact)[0];
        if (text) on("baseline: facts in a row", baseline(text), baseline(first), fact);
      }
    }
  }
  for (const name of document.querySelectorAll(".row-name, .item-title, .choice-text")) {
    const badges = name.querySelector(".badges");
    const line = texts(name)[0]!.rects[0]!;
    if (!badges || box(badges).top >= line.bottom) continue;
    for (const badge of badges.children) on("centred: badge", centre(box(badge)), (line.top + line.bottom) / 2, badge);
    on("right line: badge", box(badges).right, box(name).right, badges);
  }

  // ------------------------------------------------------------ general
  for (const el of document.querySelectorAll<HTMLElement>("a, button, input:not([type=hidden]), .choice, .picker, .picker > details[open] > summary, .picker:has(> details[open]) .option")) {
    if (!shown(el) || el.matches("input[type=radio], input[type=checkbox]")) continue;
    if (box(el).height < 43.5) problems.push(`${describe(el)} is ${round(box(el).height)} tall`);
    if (el.matches(".button") && box(el).width < 43.5) problems.push(`${el.getAttribute("aria-label") ?? describe(el)} is ${round(box(el).width)} wide`);
  }
  for (const el of document.querySelectorAll<HTMLElement>("h1, h2, p, dd, dt, li, span, a, button, label, time")) {
    // Hidden on purpose, for screen readers alone.
    if (el.matches(".picker:not(:has(> details[open])) .picker-label")) continue;
    if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflow !== "visible") problems.push(`${describe(el)} clips its text`);
    const b = box(el);
    if (b.width > 0 && (b.right > doc.clientWidth + 0.5 || b.left < -0.5)) problems.push(`${describe(el)} runs off the screen`);
  }
  for (const row of document.querySelectorAll<HTMLElement>(".actions, .item, .title-row, .bar-row")) {
    const kids = [...row.querySelectorAll<HTMLElement>(":scope > *, :scope > form > button")].filter((el) => shown(el) && el.tagName !== "FORM").map((el) => ({ el, b: box(el) }));
    for (let i = 0; i < kids.length; i++) {
      for (let j = i + 1; j < kids.length; j++) {
        const a = kids[i]!.b;
        const b = kids[j]!.b;
        if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) problems.push(`${describe(kids[i]!.el)} overlaps ${describe(kids[j]!.el)}`);
      }
    }
  }
  return result();
}

async function shoot(page: Page, variant: Variant, name: string, report: Record<string, Measured>): Promise<void> {
  if (variant.bigText) await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
  await page.waitForLoadState("networkidle");
  const result = await page.evaluate(measure);
  report[`${variant.name}/${name}`] = result;
  if (!variant.shots) return;
  const tile = Math.max(TILE, variant.height);
  const tiles = Math.ceil(result.height / tile);
  if (tiles <= 1) {
    save(`${variant.name}--${name}`, await page.screenshot({ fullPage: true }));
    return;
  }
  for (let i = 0; i < tiles; i++) {
    const clip = { x: 0, y: i * tile, width: variant.width, height: Math.min(tile, result.height - i * tile) };
    save(`${variant.name}--${name}--${i + 1}of${tiles}`, await page.screenshot({ fullPage: true, clip }));
  }
}

async function walk(browser: Browser, variant: Variant, origin: string, report: Record<string, Measured>): Promise<void> {
  const context = await browser.newContext({
    viewport: { width: variant.width, height: variant.height },
    colorScheme: variant.scheme,
    ignoreHTTPSErrors: true,
    // Only the 200% text variant injects a style, and only that needs the page's CSP lifted.
    bypassCSP: variant.bigText,
  });
  // Every variant starts from the same accounts, database and audit log, so their pictures compare.
  // A tap is enough in a real Chromium, but one without a window refuses the clipboard. WebKit doesn't know this permission.
  if (browser.browserType().name() === "chromium") await context.grantPermissions(["clipboard-write"], { origin });
  const reset = await context.request.get(`${origin}/dev/reset`);
  if (reset.status() !== 204) throw new Error(`/dev/reset answered ${reset.status()}`);
  const page = await context.newPage();
  const go = async (path: string, name: string) => {
    await page.goto(origin + path);
    await shoot(page, variant, name, report);
  };
  await page.goto(`${origin}/dev/sign-in`);
  await shoot(page, variant, "01-home", report);
  // Only passes when the page's policy lets the script in, so it checks the hash in a real browser too.
  await page.getByRole("button", { name: "Copy", exact: true }).click();
  await page.getByRole("button", { name: "Copied", exact: true }).waitFor({ timeout: 5000 });
  await shoot(page, variant, "01b-home-copied", report);
  await go(`/people/${LONG}`, "02-person-long");
  await go("/people/alex", "03-person-admin");
  await go("/people/guest", "04-person-disabled");
  await go("/add", "05-add");
  await page.getByLabel("Set a password").check();
  await shoot(page, variant, "05b-add-typed", report);
  // Values the browser's own checks let through, so the server's messages show.
  await page.getByLabel("Username").fill("Bad Name");
  await page.getByLabel("Name", { exact: true }).fill("Somebody");
  await page.getByLabel("Email").fill("somebody@example");
  const toggle = (label: string) => page.locator("summary", { hasText: label }).click();
  await toggle("Choose groups");
  await page.getByLabel("household", { exact: true }).check();
  await page.getByLabel("New group").fill("Media");
  await page.getByLabel("New password").fill("long enough password");
  await page.getByLabel("Confirm password").fill("a different password");
  await page.getByRole("button", { name: "Add person" }).click();
  await shoot(page, variant, "06-add-errors", report);
  await go("/people/robin/edit", "07-edit");
  for (const list of ["Choose groups", "Choose apps"]) await toggle(list);
  await page.getByLabel("Radarr").check();
  await shoot(page, variant, "07b-edit-picking", report);
  for (const list of ["Choose groups", "Choose apps"]) await toggle(list);
  await shoot(page, variant, "07c-edit-picked", report);
  await page.getByLabel("Name").fill("Robin");
  await page.getByLabel("Last day").fill("2099-12-31");
  await page.getByRole("button", { name: "Save" }).click();
  await shoot(page, variant, "08-person-saved", report);
  await go("/people/robin/password", "09-password");
  await page.goto(`${origin}/people/robin`);
  await page.getByRole("link", { name: "Generate temporary password" }).click();
  await shoot(page, variant, "09b-confirm-temporary-password", report);
  await page.getByRole("button", { name: "Generate temporary password" }).click();
  await shoot(page, variant, "10-temporary-password", report);
  await go(`/people/${LONG}/delete`, "11-confirm-delete-person");
  await page.goto(`${origin}/people/${LONG}`);
  await page.getByRole("link", { name: "Remove", exact: true }).first().click();
  await shoot(page, variant, "12-confirm-remove-passkey", report);
  await go("/log", "13-log");
  await go("/backups", "17-backups");
  await page.getByRole("link", { name: "Restore" }).last().click();
  await shoot(page, variant, "18-restore", report);
  await go("/apps", "19-apps");
  await go("/apps/sonarr", "25-app");
  await page.getByLabel("Visiting Guest").check();
  await page.getByRole("button", { name: "Save" }).click();
  await shoot(page, variant, "26-app-saved", report);
  await go("/setup", "27-setup");
  await page.getByRole("button", { name: "Send a test" }).click();
  await shoot(page, variant, "28-setup-tested", report);
  await go(`/people/${LONG}/sign-ins?page=2`, "29-sign-ins");
  await go("/?q=featherstonehaugh", "30-search");
  await go("/?q=nobody", "31-search-none");
  // Focus rings, which only keyboard use shows: a field, then a button reached by Tab.
  await page.goto(`${origin}/add`);
  await page.getByLabel("Email").focus();
  await shoot(page, variant, "15-focus-field", report);
  await page.keyboard.press("Tab");
  await page.getByRole("button", { name: "Add person" }).focus();
  await shoot(page, variant, "16-focus-button", report);
  await page.goto(`${origin}/`);
  await page.getByRole("button", { name: "Sign out" }).click();
  await shoot(page, variant, "14-signed-out", report);
  await context.close();
}

/** The pages that differ for a provider with sign-in links in place of passwords. */
async function walkLinks(browser: Browser, variant: Variant, origin: string, report: Record<string, Measured>): Promise<void> {
  const context = await browser.newContext({ viewport: { width: variant.width, height: variant.height }, colorScheme: variant.scheme, ignoreHTTPSErrors: true, bypassCSP: variant.bigText });
  const page = await context.newPage();
  await page.goto(`${origin}/dev/sign-in`);
  await shoot(page, variant, "20-links-home", report);
  await page.goto(`${origin}/people/alex`);
  await shoot(page, variant, "21-links-person-admin", report);
  await page.goto(`${origin}/add`);
  await page.getByLabel("Username").fill("lodger");
  await page.getByLabel("Name", { exact: true }).fill("Summer Lodger");
  await shoot(page, variant, "22-links-add", report);
  await page.getByRole("button", { name: "Add person" }).click();
  await shoot(page, variant, "23-links-added", report);
  await page.getByRole("button", { name: "Generate sign\u2011in link" }).click();
  await shoot(page, variant, "24-link", report);
  await context.close();
}

// Each variant gets a server of its own, because the walk edits the fixtures
// and /dev/reset puts back only its own server's.
const WORKERS = 10;
const firstPort = 8450 + Math.floor(Math.random() * 400);
const reports: Record<string, Measured>[] = VARIANTS.map(() => ({}));
const queue = [...VARIANTS.entries()];
const browsers = new Map<BrowserType, Browser>();
// Stopped once more at the end, since a walk that fails ends the run while others are still going.
const stops: (() => void)[] = [];
try {
  for (const { browser } of ENGINES) browsers.set(browser, await browser.launch());
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [i, variant] = next;
      const runs: { port: number; env: Record<string, string>; walk: typeof walk }[] = [
        { port: firstPort + i, env: {}, walk },
        { port: firstPort + VARIANTS.length + i, env: { DEV_PROVIDER: "memory" }, walk: walkLinks },
      ];
      for (const run of runs) {
        const stop = await startServer(run.port, run.env);
        stops.push(stop);
        try {
          await run.walk(browsers.get(variant.browser)!, variant, `https://localhost:${run.port}`, reports[i]!);
        } finally {
          stop();
        }
      }
    }
  }));
} finally {
  for (const stop of stops) stop();
  await Promise.all([...browsers.values()].map((browser) => browser.close()));
}
const report: Record<string, Measured> = Object.assign({}, ...reports);

// Every distinct value per check and per gap, at normal and at 200% text.
const summary: Record<string, Record<string, number[]>> = {};
for (const [key, value] of Object.entries(report)) {
  const scale = key.includes("200text") ? "200% text" : "normal text";
  for (const [kind, values] of [...Object.entries(value.gaps).map(([k, v]) => [`gap ${k}`, v] as const), ...Object.entries(value.offsets)]) {
    const seen = ((summary[scale] ??= {})[kind] ??= []);
    for (const v of values) if (!seen.includes(v)) seen.push(v);
  }
}
for (const kinds of Object.values(summary)) for (const values of Object.values(kinds)) values.sort((a, b) => a - b);

writeFileSync(join(out, "report.json"), JSON.stringify({ summary, pages: report }, null, 2), { flag: "wx" });
let count = 0;
for (const [key, value] of Object.entries(report)) {
  if (value.problems.length === 0) continue;
  count += value.problems.length;
  console.log(`\n${key}`);
  for (const problem of value.problems) console.log(`  ${problem}`);
}
for (const [scale, kinds] of Object.entries(summary)) {
  console.log(`\n${scale}`);
  for (const [kind, values] of Object.entries(kinds).sort()) console.log(`  ${kind}: ${values.join(", ")}`);
}
console.log(`\n${count} layout problems. Screenshots and report.json in ${out}`);

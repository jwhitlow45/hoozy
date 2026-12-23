import { createHash } from "node:crypto";
import { Html, html } from "./html.ts";
import { MARKS } from "./icons.ts";

/**
 * The only script on any page. Copying to the clipboard can't be done without
 * one. Its text never changes, so a page that holds it is sent with a policy
 * that names its hash (see http.ts), and the browser runs nothing else. The
 * button starts out hidden, so one that can't work is never seen.
 */
const SCRIPT = `{
  const button = document.currentScript.previousElementSibling;
  const value = button.previousElementSibling;
  let timer;
  button.hidden = false;
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(value.textContent);
    } catch {
      getSelection().selectAllChildren(value);
      return;
    }
    button.classList.add("copied");
    clearTimeout(timer);
    timer = setTimeout(() => button.classList.remove("copied"), 2000);
  });
}`;

export const COPY_SCRIPT = new Html(`<script>${SCRIPT}</script>`);

export const COPY_SCRIPT_SOURCE = `'sha256-${createHash("sha256").update(SCRIPT).digest("base64")}'`;

/** What someone passes on, in an element that holds nothing else, with a button that copies it. */
export function copyable(value: Html): Html {
  return html`<div class="copyable">${value}<button class="button copy" type="button" aria-live="polite" hidden><span>${MARKS.copy}Copy</span><span>${MARKS.check}Copied</span></button>${COPY_SCRIPT}</div>`;
}

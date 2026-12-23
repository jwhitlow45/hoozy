import type { Alerts } from "../alerts.ts";
import { type Html, html } from "../html.ts";
import { MARKS } from "../icons.ts";
import type { Check } from "../provider.ts";
import type { Session } from "../session.ts";
import { csrfField, type Frame, layout, message, notice, prose, time } from "./page.ts";

/** What works and what doesn't. The first come first, so a page with nothing to do starts by saying so. */
export function setupPage(frame: Frame & { session: Session }, checks: Check[], alerts: Pick<Alerts, "service" | "last"> | undefined, now: Date): Html {
  const [fix, note, good] = (["fix", "note", "good"] as const).map((state) => checks.filter((check) => check.state === state)) as [Check[], Check[], Check[]];
  return layout(frame, {
    head: html`<h1>Setup</h1>`,
    body: html`${fix.length > 0 ? checkCard("To fix", "fix", fix, MARKS.cross, "bad-mark") : notice("good", "Nothing to fix.")}
${note.length > 0 && checkCard("Worth a look", "note", note, MARKS.alert, "warn-mark")}
${alerts && alertsCard(alerts, frame.session, now)}
${checkCard("Working", "good", good, MARKS.check, "good-mark")}`,
  });
}

function checkCard(title: string, id: string, checks: Check[], icon: Html, mark: string): Html {
  return html`<section class="card" aria-labelledby="${id}">
<h2 id="${id}">${title}</h2>
<ul class="list">
${checks.map((check) => html`<li class="item"><span class="item-text marked ${mark}">
${icon}
<span class="${check.help ? "item-title" : ""}">${message(check.title)}</span>
${check.help && html`<span class="meta">${whole(check.help)}</span>`}
</span></li>`)}
</ul>
</section>`;
}

/** Prose where a word such as X-Forwarded-For or Europe/Paris stays on one line. */
function whole(text: string): Html {
  return html`${prose(text).split(/( )/).map((word) => (/[-/]/.test(word) ? html`<span class="nobreak">${word}</span>` : word))}`;
}

function alertsCard({ service, last }: Pick<Alerts, "service" | "last">, session: Session, now: Date): Html {
  return html`<section class="card" aria-labelledby="alerts">
<h2 id="alerts">Alerts</h2>
<p class="meta">${prose(`Send a test to check that alerts reach ${service}. Each change, admin sign\u2011in and ban sends one.`)}</p>
${last && !last.problem && html`<p>Last sent ${time(last.time, now)}.</p>`}
<form class="actions" method="post" action="/setup/test-alert">${csrfField(session)}<button class="button small">Send a test</button></form>
</section>`;
}

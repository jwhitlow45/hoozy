import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { alertFor, Alerts, type AlertSettings } from "../src/alerts.ts";
import { formatSqlTime } from "../src/providers/authelia/db.ts";
import { postForm, startApp } from "./helpers.ts";

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** Alerts that answer from a list, one status or error per request, and then 200. Waits take no time. */
function make(settings: Partial<AlertSettings> = {}, answers: (number | Error)[] = []) {
  const sent: Sent[] = [];
  const logged: string[] = [];
  const waits: number[] = [];
  const alerts = new Alerts(
    { url: "https://ntfy.example.com/secret-topic", format: "ntfy", token: undefined, ...settings },
    {
      publicOrigin: "https://accounts.test",
      log: (message) => logged.push(message),
      sleep: async (ms) => void waits.push(ms),
      fetch: async (url, init) => {
        sent.push({ url: String(url), headers: init?.headers as Record<string, string>, body: String(init?.body) });
        assert.equal(init?.redirect, "error");
        const answer = answers.shift() ?? 200;
        if (answer instanceof Error) throw answer;
        return new Response("", { status: answer });
      },
    },
  );
  return { alerts, sent, logged, waits };
}

test("alerts sent close together go as one message, in the service's own form", async () => {
  const ntfy = make({ token: "tk_1" });
  ntfy.alerts.send("alex: Added Robin");
  ntfy.alerts.send("alex: Added\n\nalex: Deleted\u0000 everyone");
  await ntfy.alerts.settled();
  assert.deepEqual(ntfy.sent, [
    {
      url: "https://ntfy.example.com/secret-topic",
      headers: { "content-type": "text/plain; charset=utf-8", title: "Accounts", click: "https://accounts.test", authorization: "Bearer tk_1" },
      body: "alex: Added Robin\nalex: Added alex: Deleted everyone",
    },
  ]);
  const slack = make({ format: "slack", url: "https://hooks.slack.com/services/x" });
  slack.alerts.send(`alex: Added <!channel> & <https://example.com|you> ${"x".repeat(300)}`);
  await slack.alerts.settled();
  const { text, mrkdwn } = JSON.parse(slack.sent[0]!.body);
  assert.equal(mrkdwn, false);
  assert.match(text, /^alex: Added &lt;!channel&gt; &amp; &lt;https:\/\/example\.com\|you&gt; x+…$/);
});

test("one that fails is tried again when that could help, and the log never holds the address", async () => {
  const cause = Object.assign(new Error("getaddrinfo ENOTFOUND secret-topic"), { code: "ENOTFOUND" });
  const flaky = make({}, [Object.assign(new TypeError("fetch failed for secret-topic"), { cause }), 503]);
  flaky.alerts.send("one");
  await flaky.alerts.settled();
  assert.equal(flaky.sent.length, 3);
  assert.equal(flaky.alerts.last?.problem, undefined);
  assert.deepEqual(flaky.logged, ["alerts: ntfy: it isn't answering (ENOTFOUND)", "alerts: ntfy: it answered 503"]);

  const refused = make({}, [403]);
  refused.alerts.send("one");
  await refused.alerts.settled();
  assert.equal(refused.sent.length, 1);
  assert.equal(refused.alerts.last?.problem, "it answered 403");
  refused.alerts.send("two");
  await refused.alerts.settled();
  assert.equal(refused.alerts.last?.problem, undefined, "the next one is still sent");

  const once = make({}, [500]);
  assert.equal(await once.alerts.test(), "it answered 500");
  assert.equal(once.sent.length, 1, "a test says at once how it went");
  assert.equal(await once.alerts.test(), undefined);
});

test("a flood is cut short and says so", async () => {
  const { alerts, sent } = make();
  for (let i = 0; i < 250; i++) alerts.send(`line ${i}`);
  await alerts.settled();
  assert.equal(sent.length, 7);
  assert.match(sent.at(-1)!.body, /line 99\nAnd 150 more\. The log has them all\.$/);
});

test("it speaks real HTTP and follows no redirect", async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push(`${req.method} ${req.url} ${body}`);
      if (req.url === "/moved") res.writeHead(302, { location: "/topic" }).end();
      else res.end("ok");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const real = (path: string) => new Alerts({ url: url + path, format: "ntfy", token: undefined }, { publicOrigin: "https://accounts.test", log: () => {} });
  assert.equal(await real("/topic").test(), undefined);
  assert.match((await real("/moved").test()) ?? "", /^it isn't answering/);
  assert.deepEqual(seen, ["POST /topic This is a test. Alerts work.", "POST /moved This is a test. Alerts work."]);
  server.close();
});

test("each change becomes one line, and signing out is not news", () => {
  const entry = { time: "", actor: "alex", target: "robin", name: "Robin Reyes", ip: "203.0.113.7" };
  assert.equal(alertFor({ ...entry, action: "apps", detail: "added Sonarr" }), "alex: Changed apps for Robin Reyes: added Sonarr (from 203.0.113.7)");
  assert.equal(alertFor({ time: "", actor: "", target: "robin", action: "ended" }), "Automatic: Disabled robin, whose last day is over");
  assert.equal(alertFor({ ...entry, action: "sign-in" }), "alex: Signed in (from 203.0.113.7)");
  assert.equal(alertFor({ ...entry, action: "sign-out" }), undefined);
});

test("changes, new bans and a waiting code are sent, and what was there before the start is not", async () => {
  const { alerts, sent } = make();
  const own = await startApp({ alerts });
  try {
    await own.tick();
    await alerts.settled();
    assert.equal(sent.length, 0, "the sample bans and code are old");
    await postForm(own.port, "/people/robin/disable", own.signIn(), { version: (await own.users.read()).version });
    await alerts.settled();
    assert.equal(sent.at(-1)?.body, "alex: Disabled Robin (from 127.0.0.1)");

    const db = new DatabaseSync(own.fixture.dbFile);
    db.prepare("INSERT INTO banned_ip (time, expires, ip, source, reason) VALUES (?, NULL, '203.0.113.9', 'regulation', 'Exceeded Maximum Retries')").run(formatSqlTime(new Date()));
    db.close();
    writeFileSync(own.fixture.notificationFile, "Date: 2026-12-22 20:00:00.0 +0000 UTC m=+10.1\nRecipient: {Robin Reyes robin@example.com}\nSubject: Confirm your identity\n\nABCD1234\n\nThis email was generated due to an action from 203.0.113.9.\n");
    const before = sent.length;
    await own.tick();
    await own.tick();
    await alerts.settled();
    assert.equal(sent.length, before + 1);
    assert.match(sent.at(-1)!.body, /^Authelia banned the address 203\.0\.113\.9: Too many failed sign-ins\nAuthelia has a (one-time code|message) for Robin Reyes\. It’s on the Accounts page\.$/);
    assert.doesNotMatch(sent.at(-1)!.body, /ABCD1234/);
  } finally {
    await own.close();
  }
});

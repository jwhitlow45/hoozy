import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { MemoryProvider } from "../fixtures/memory-provider.ts";
import { formatSqlTime } from "../src/providers/authelia/db.ts";
import { cookieFor, request, startApp } from "./helpers.ts";

test("someone's whole sign-in history is a page at a time, newest first", async () => {
  const own = await startApp();
  try {
    const headers = cookieFor(own.signIn());
    const db = new DatabaseSync(own.fixture.dbFile);
    const add = db.prepare("INSERT INTO authentication_logs (time, successful, banned, username, auth_type, remote_ip, request_method) VALUES (?, 1, 0, 'guest', '1FA', ?, 'POST')");
    for (let i = 1; i <= 60; i++) add.run(formatSqlTime(new Date(Date.UTC(2026, 10, 1) + i * 1000)), `203.0.113.${i}`);
    db.close();
    const read = async (path: string) => {
      const { status, body } = await request(own.port, { path, headers });
      return { status, body, addresses: [...body.replaceAll("<wbr>", "").matchAll(/203\.0\.113\.(\d+)/g)].map((match) => Number(match[1])) };
    };

    const person = await read("/people/guest");
    assert.deepEqual(person.addresses, [60, 59, 58, 57, 56]);
    assert.match(person.body, /href="\/people\/guest\/sign-ins">See all/);
    const first = await read("/people/guest/sign-ins");
    assert.deepEqual([first.addresses.length, first.addresses[0], first.addresses.at(-1)], [25, 60, 36]);
    assert.match(first.body, /href="\/people\/guest\/sign-ins\?page=2">Older</);
    assert.doesNotMatch(first.body, />Newer</);
    const last = await read("/people/guest/sign-ins?page=3");
    assert.equal(last.addresses.at(-1), 1);
    assert.match(last.body, /href="\/people\/guest\/sign-ins\?page=2">Newer</);
    assert.match((await read("/people/guest/sign-ins?page=2")).body, /href="\/people\/guest\/sign-ins">Newer</);
    assert.doesNotMatch(last.body, />Older</);
    assert.match((await read("/people/guest/sign-ins?page=9")).body, /There are no older ones\./);
    for (const page of ["0", "-1", "1.5", "01", "99999", "1%20OR%201", ""]) assert.equal((await read(`/people/guest/sign-ins?page=${page}`)).status, 404, page);
    assert.equal((await read("/people/nobody/sign-ins")).status, 404);
  } finally {
    await own.close();
  }
});

test("a provider without a history says so", async () => {
  const own = await startApp({ provider: new MemoryProvider("alex") });
  try {
    const { status, body } = await request(own.port, { path: "/people/robin/sign-ins", headers: cookieFor(own.signIn()) });
    assert.equal(status, 200);
    assert.match(body, /Example ID has no sign\u2011ins this page can read right\snow\./);
  } finally {
    await own.close();
  }
});

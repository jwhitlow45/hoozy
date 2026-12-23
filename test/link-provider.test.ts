import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryProvider } from "../fixtures/memory-provider.ts";
import { AppList } from "../src/apps.ts";
import { ConflictError, ProviderError } from "../src/provider.ts";
import { cookieFor, postForm, request, startApp } from "./helpers.ts";
import { checkProvider } from "./provider-contract.ts";

/** The pages with a provider unlike Authelia: no passwords, no sign-in history, and here no apps either. */

test("the stand-in does what every provider must", async () => {
  const provider = new MemoryProvider("alex");
  await checkProvider(provider, {
    adminUser: "alex",
    async enroll({ username }, { passkeys, totp }) {
      for (let i = 0; i < passkeys; i++) provider.enroll(username, `Phone ${i}`);
      if (totp) provider.enroll(username, "Authenticator app", "totp");
    },
  });
});

test("with links in place of passwords, no page offers a password and no route takes one", async () => {
  const own = await startApp({ provider: new MemoryProvider("alex"), apps: new AppList() });
  try {
    const session = own.signIn();
    for (const path of ["/", "/add", "/people/robin", "/people/robin/edit"]) {
      const page = await request(own.port, { path, headers: cookieFor(session) });
      assert.equal(page.status, 200, path);
      assert.doesNotMatch(page.body, /type="password"|Set password|temporary password|Authelia|>Apps</i, path);
    }
    const person = await request(own.port, { path: "/people/robin", headers: cookieFor(session) });
    assert.match(person.body, /Example ID doesn’t use\spasswords\./);
    assert.doesNotMatch(person.body, /id="sign-ins"/, "no history is not the same as an empty one");
    const home = await request(own.port, { path: "/", headers: cookieFor(session) });
    assert.doesNotMatch(home.body, /Never signed in/, "nor said to be never");
    for (const path of ["/people/robin/password", "/people/robin/temporary-password"]) {
      assert.equal((await request(own.port, { path, headers: cookieFor(session) })).status, 404, path);
      assert.equal((await postForm(own.port, path, session, { password: "a long enough password", password2: "a long enough password" })).status, 404, path);
    }
  } finally {
    await own.close();
  }
});

test("a sign-in link is made only by POST, shown once, and never logged", async () => {
  const own = await startApp({ provider: new MemoryProvider("alex"), apps: new AppList() });
  try {
    const session = own.signIn();
    const added = await postForm(own.port, "/add", session, { version: "", username: "lodger", displayname: "Lodger", email: "" });
    assert.equal(added.status, 303);
    const page = await request(own.port, { path: "/people/lodger", headers: cookieFor(session) });
    assert.match(page.body, /Added Lodger, but they can’t sign in until you give them/);
    assert.equal((await request(own.port, { path: "/people/lodger/sign-in-link", headers: cookieFor(session) })).status, 404);
    const made = await postForm(own.port, "/people/lodger/sign-in-link", session, {});
    assert.equal(made.status, 200);
    const url = /<p class="code secret link">([^<]+)<\/p>/.exec(made.body)?.[1] ?? "";
    assert.match(url, /^https:\/\/id\.example\.com\/lc\//);
    const entries = await own.audit.recent(10);
    assert.deepEqual(entries.map((entry) => entry.action), ["sign-in-link", "add"]);
    assert.doesNotMatch(JSON.stringify(entries), /id\.example\.com/);
  } finally {
    await own.close();
  }
});

test("the list warns of no second factor only when that is certain, and leaves out what it doesn't know", async () => {
  const provider = new MemoryProvider("alex");
  const own = await startApp({ provider });
  const overview = provider.overview.bind(provider);
  try {
    const session = own.signIn();
    for (const [passkeys, totp, others, factors, warns, other] of [
      [0, 0, false, ["0 passkeys", "0 authenticator apps"], true, false],
      [0, 0, undefined, ["0 passkeys", "0 authenticator apps"], false, false],
      [0, undefined, undefined, ["0 passkeys"], false, false],
      [undefined, undefined, undefined, [], false, false],
      [0, 0, true, ["0 passkeys", "0 authenticator apps"], false, true],
      [0, 2, true, ["0 passkeys", "2 authenticator apps"], false, false],
      [1, 0, false, ["1 passkey", "0 authenticator apps"], false, false],
    ] as const) {
      provider.overview = async () => {
        const result = await overview();
        for (const summary of result.summaries.values()) Object.assign(summary, { passkeys, totp, others });
        return result;
      };
      const page = (await request(own.port, { path: "/", headers: cookieFor(session) })).body;
      const counts = /<span class="meta counts">[^]*?<\/svg>\d+<\/span><\/span>/.exec(page)?.[0] ?? "";
      const said = [...counts.matchAll(/aria-label="([^"]+)"/g)].map(([, words]) => words).filter((words) => !/^\d+ apps?$/.test(words!));
      assert.deepEqual(said, factors);
      assert.equal(counts.includes("count warn"), warns, factors.join());
      assert.equal(page.includes("No second factor"), warns, factors.join());
      assert.equal(page.includes("Other second factor"), other);
    }
  } finally {
    await own.close();
  }
});

test("recovery codes don't count as the admin's way back in", async () => {
  const provider = new MemoryProvider("alex");
  const own = await startApp({ provider, apps: new AppList() });
  try {
    const session = own.signIn();
    const admin = (await provider.directory()).people.find((p) => p.username === "alex")!;
    const [passkey, other] = (await provider.details(admin)).factors!;
    await provider.removeFactor(admin, other!.id, true);
    provider.enroll("alex", "Recovery codes", "other");
    const codes = (await provider.details(admin)).factors!.find((factor) => factor.kind === "other")!;
    const page = await request(own.port, { path: "/people/alex", headers: cookieFor(session) });
    assert.match(page.body, /Your only passkey can’t be\sremoved here, because the others can run out\.|Your only passkey can’t be removed here, because the others can run\sout\./);
    assert.ok(!page.body.includes(`/factors/${passkey!.id}/delete`));
    assert.ok(page.body.includes(`/factors/${codes.id}/delete`));
    await postForm(own.port, `/people/alex/factors/${passkey!.id}/delete`, session, {});
    assert.equal((await provider.details(admin)).factors!.length, 2, "nor by asking for it anyway");
    await postForm(own.port, `/people/alex/factors/${codes.id}/delete`, session, {});
    assert.deepEqual((await provider.details(admin)).factors!.map((factor) => factor.id), [passkey!.id]);
  } finally {
    await own.close();
  }
});

test("changes run one at a time, so two at once can't take the admin's last two second factors", async () => {
  const provider = new MemoryProvider("alex");
  // As slow between its check and its write as a provider across a network.
  const remove = provider.removeFactor.bind(provider);
  let running = 0;
  provider.removeFactor = async (person, id, keepOne) => {
    assert.equal(++running, 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    running--;
    return remove(person, id, keepOne);
  };
  const own = await startApp({ provider });
  try {
    const session = own.signIn();
    const admin = (await provider.directory()).people.find((p) => p.username === "alex")!;
    const { factors = [] } = await provider.details(admin);
    assert.equal(factors.length, 2);
    const answers = await Promise.all(factors.map((factor) => postForm(own.port, `/people/alex/factors/${factor.id}/delete`, session, {})));
    assert.deepEqual(answers.map((answer) => answer.status), [303, 303]);
    assert.equal((await provider.details(admin)).factors!.length, 1);
  } finally {
    await own.close();
  }
});

test("a provider that can't be reached gets a page that says so, and a refused change goes back to the person", async () => {
  const provider = new MemoryProvider("alex");
  const own = await startApp({ provider });
  try {
    const session = own.signIn();
    const { version } = (await provider.directory()).people.find((p) => p.username === "robin")!;
    provider.setDisabled = async () => {
      throw new ProviderError("Example ID refused this app’s access.", "the part for the log");
    };
    assert.equal((await postForm(own.port, "/people/robin/disable", session, { version })).status, 303);
    const back = await request(own.port, { path: "/people/robin", headers: cookieFor(session) });
    assert.match(back.body, /Example ID refused this app’s\saccess\./);
    assert.doesNotMatch(back.body, /the part for the log/);
    provider.setDisabled = async () => {
      throw new ConflictError();
    };
    await postForm(own.port, "/people/robin/disable", session, { version });
    assert.match((await request(own.port, { path: "/people/robin", headers: cookieFor(session) })).body, /This changed while you were here/);

    provider.directory = async () => {
      throw new ProviderError("Example ID isn’t answering. Try again in a minute.");
    };
    for (const path of ["/", "/add", "/people/robin", "/log"]) {
      const page = await request(own.port, { path, headers: cookieFor(session) });
      assert.equal(page.status, 503, path);
      assert.match(page.body, /Can’t read Example ID/, path);
      assert.match(page.body, /isn’t answering/, path);
    }
  } finally {
    await own.close();
  }
});

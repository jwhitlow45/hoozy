import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { ConflictError, ProviderError } from "../../src/provider.ts";
import { Api, ApiError, RefusedError, refuseStale, segment, versionOf } from "../../src/providers/api.ts";

const TOKEN = "the-secret-token";
let answer: RequestListener = () => {};
const requests: { method: string | undefined; url: string | undefined; auth: string | undefined }[] = [];
const server = createServer((req, res) => {
  requests.push({ method: req.method, url: req.url, auth: req.headers.authorization });
  answer(req, res);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => server.close());
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const api = (token = TOKEN, base = url) => new Api({ name: "Example ID", url: base, authorize: () => ({ authorization: `Bearer ${token}` }) });

/** What was thrown, after checking that nothing in it gives the token away. */
async function thrown(work: Promise<unknown>, token = TOKEN): Promise<Error> {
  try {
    await work;
  } catch (error) {
    const { message, stack, log } = error as ProviderError;
    assert.ok(![message, stack, log].join().includes(token.split("\n")[0]!), "the token is not in the error");
    return error as Error;
  }
  throw new assert.AssertionError({ message: "nothing was thrown" });
}

test("an answer is read as JSON, and an empty one is nothing", async () => {
  answer = (_, res) => res.end('{"a":1}');
  assert.deepEqual(await api().get("/people", { page: 2, search: "a&b=c", none: undefined }), { a: 1 });
  assert.deepEqual(requests.at(-1), { method: "GET", url: "/people?page=2&search=a%26b%3Dc", auth: `Bearer ${TOKEN}` });
  answer = (_, res) => res.writeHead(204).end();
  assert.equal(await api().request("DELETE", "/people/1"), undefined);
});

test("refusals and trouble become words for the page, and the log says which request it was", async () => {
  for (const status of [401, 403]) {
    answer = (_, res) => res.writeHead(status).end('{"why":"expired"}');
    const error = await thrown(api().get("/people", { search: "robin" }));
    assert.ok(error instanceof RefusedError);
    assert.deepEqual([error.status, error.body, error.log], [status, { why: "expired" }, `Example ID: GET /people answered ${status}`], "with no query, as that can name someone");
  }
  answer = (_, res) => res.writeHead(429).end();
  assert.match((await thrown(api().get("/people"))).message, /too many requests/);
  answer = (_, res) => res.end("<html>a sign-in page</html>");
  assert.match((await thrown(api().get("/people"))).message, /Check PROVIDER_URL/);
  answer = (_, res) => res.writeHead(400).end('{"field":"email"}');
  const error = await thrown(api().get("/people"));
  assert.ok(error instanceof ApiError && !(error instanceof ProviderError));
  assert.deepEqual([error.status, error.body], [400, { field: "email" }]);
  const gone = (await thrown(api(TOKEN, "http://127.0.0.1:1").get("/people"))) as ProviderError;
  assert.match(gone.message, /isn’t answering/);
  assert.match(gone.log ?? "", /^Example ID: GET \/people: ./);
});

test("the credential never follows a redirect", async () => {
  answer = (req, res) => (req.url === "/start" ? res.writeHead(307, { location: `${url}/elsewhere` }).end() : res.end("{}"));
  assert.match((await thrown(api().get("/start"))).message, /isn’t answering/);
  assert.equal(requests.at(-1)?.url, "/start");
});

test("a credential that can't be sent is not quoted in the error", async () => {
  const token = "first-half\nsecond-half";
  const error = await thrown(api(token).get("/people"), token);
  assert.ok(error instanceof ProviderError && !error.log?.includes("second-half"));
});

test("an answer without end is cut off", async () => {
  answer = (_, res) => {
    const chunk = Buffer.alloc(1024 * 1024, "a");
    const more = () => {
      while (!res.destroyed && res.write(chunk));
    };
    res.on("drain", more);
    more();
  };
  assert.match((await thrown(api().get("/people"))).message, /longer answer/);
});

test("a value in a path stays one segment", () => {
  assert.equal(segment("a/../b?c#d"), "a%2F..%2Fb%3Fc%23d");
  for (const value of ["", ".", ".."]) assert.throws(() => segment(value));
});

test("a stale version is refused, and so is someone who is gone", () => {
  const person = { version: versionOf("a", ["b"]) };
  refuseStale(person, versionOf("a", ["b"]));
  assert.throws(() => refuseStale(person, versionOf("a", ["c"])), ConflictError);
  assert.throws(() => refuseStale(undefined, person.version), ConflictError);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { AppsFileError, loadApps, parseApps } from "../src/apps.ts";

const refused = (text: string, message: RegExp) => assert.throws(() => parseApps(text), (error: unknown) => error instanceof AppsFileError && message.test(error.message), text);

test("an app needs only a name, and gets an ID, a group and an icon from it", () => {
  const [app] = parseApps("apps:\n  - name: Home Assistant\n").all;
  assert.equal(app?.id, "home-assistant");
  assert.equal(app?.group, "app-home-assistant");
  assert.equal(app?.everyRequest, false, "the slower promise, unless the file says otherwise");
  const [own] = parseApps("apps:\n  - {name: Sonarr, id: tv, group: Sonarr Users, icon: tv, checked: every-request}\n").all;
  assert.deepEqual([own?.id, own?.group, own?.everyRequest], ["tv", "Sonarr Users", true], "a group the provider already has can be used as it is");
});

test("which groups are apps", () => {
  const list = parseApps("apps:\n  - name: Sonarr\n  - name: Radarr\n  - name: audiobookshelf\n");
  assert.deepEqual(list.all.map((app) => app.name), ["audiobookshelf", "Radarr", "Sonarr"], "by name, whatever the order in the file");
  assert.deepEqual(list.of(["household", "app-radarr"]).map((app) => app.name), ["Radarr"]);
  assert.deepEqual(list.others(["household", "app-radarr", "app-gone"]), ["household", "app-gone"]);
});

test("no file, or an empty one, means no apps", () => {
  assert.equal(loadApps("/nonexistent/apps.yml").all.length, 0);
  for (const text of ["", "# nothing yet\n", "apps:\n"]) assert.equal(parseApps(text).all.length, 0, text);
});

test("anything unclear is refused rather than guessed at", () => {
  refused("apps: [", /not valid YAML/);
  refused("- name: Sonarr", /needs a list under `apps`/);
  refused("app:\n  - name: Sonarr", /needs a list under `apps`/);
  refused("apps:\n  - Sonarr", /app 1 is not a set of keys/);
  refused("apps:\n  - icon: tv", /app 1 has no name/);
  refused("apps:\n  - {name: Sonarr, grup: tv}", /unknown key, grup/);
  refused("apps:\n  - {name: 7}", /name must be text/);
  refused("apps:\n  - {name: 映画}", /give it an id/);
  refused("apps:\n  - {name: Sonarr, icon: constructor}", /no icon is called constructor/);
  refused("apps:\n  - {name: Sonarr, checked: always}", /checked must be/);
  refused("apps:\n  - name: Sonarr\n  - name: sonarr", /two apps have the id sonarr/);
  refused("apps:\n  - {name: Sonarr, group: tv}\n  - {name: Radarr, group: tv}", /two apps have the group tv/);
});

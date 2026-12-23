import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

/**
 * The development sign-in shortcut must be impossible to reach in the
 * production image. These checks hold the lines that guarantee it.
 */

const root = new URL("..", import.meta.url).pathname;
const read = (path: string) => readFileSync(join(root, path), "utf8");

function sourceFiles(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sourceFiles(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

test("the Dockerfile copies only the package files, src/ and installed dependencies", () => {
  const copies = read("Dockerfile")
    .split("\n")
    .filter((line) => /^COPY\b/.test(line));
  assert.ok(copies.length > 0);
  for (const line of copies) {
    const parts = line.replace(/^COPY\s+/, "").split(/\s+/);
    if (parts[0]?.startsWith("--from=")) continue;
    const sources = parts.slice(0, -1);
    for (const source of sources) {
      assert.ok(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "src"].includes(source), `unexpected COPY source ${source}`);
    }
  }
});

test("the build context leaves out dev/, test/, fixtures/ and secrets", () => {
  const ignored = read(".dockerignore").split("\n").map((line) => line.trim());
  for (const path of ["dev", "test", "fixtures", "secrets", "**/.env"]) assert.ok(ignored.includes(path), path);
});

test("nothing in src/ reaches into dev/, test/ or fixtures/, or knows the shortcut", () => {
  for (const file of sourceFiles("src")) {
    const text = read(file);
    assert.doesNotMatch(text, /from\s+["']\.\.\/(dev|test|fixtures)\//, file);
    assert.doesNotMatch(text, /import\(\s*["']\.\.\/(dev|test|fixtures)\//, file);
    assert.doesNotMatch(text, /\/dev\/sign-in/, file);
  }
});

test("the development server refuses to run outside NODE_ENV=test", () => {
  assert.match(read("dev/main.ts"), /if \(process\.env\.NODE_ENV !== "test"\) \{\n\s+console\.error\([^)]*\);\n\s+process\.exit\(1\);/);
  assert.match(read("Dockerfile"), /ENV NODE_ENV=production/);
});

test("the production entry point never allows plain http to the provider", () => {
  const main = read("src/main.ts");
  assert.match(main, /new OidcLogin\(\{/);
  assert.doesNotMatch(main, /allowLoopbackHttp/);
});

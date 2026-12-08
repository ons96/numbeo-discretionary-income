// Oracle for the atomic-write promise in lib/store.mjs.
//
// The crawlers run on a machine that gets suspended, and the whole point of
// writeJsonAtomic is that a kill mid-write leaves the previous file readable
// instead of a truncated half-JSON. These tests check the property rather than
// the implementation: a reader that opened the file before the write must still
// see the old bytes afterwards, which is only true when the target is replaced
// by rename and never truncated in place.
//
// Run: node --test scraper/lib/store.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeJsonAtomic, writeIfChanged } from "./store.mjs";

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "numbeo-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("writes the payload and creates missing parent directories", async (t) => {
  const dir = await scratch(t);
  const target = join(dir, "nested", "deeper", "cities.json");

  await writeJsonAtomic(target, { count: 2, cities: ["a", "b"] }, 2);

  assert.deepEqual(JSON.parse(await readFile(target, "utf8")), {
    count: 2,
    cities: ["a", "b"],
  });
  assert.deepEqual(await readdir(join(dir, "nested", "deeper")), ["cities.json"]);
});

test("a reader that opened the file first still sees the old bytes", async (t) => {
  const dir = await scratch(t);
  const target = join(dir, "cities.json");
  await writeJsonAtomic(target, { generatedAt: "old", count: 1 });

  const before = await open(target, "r");
  t.after(() => before.close());

  await writeJsonAtomic(target, { generatedAt: "new", count: 2 });

  // Rename swaps the directory entry; the handle keeps the previous inode.
  // An in-place write would have mutated this reader's bytes too.
  const seenByOldReader = JSON.parse(await before.readFile("utf8"));
  assert.equal(seenByOldReader.generatedAt, "old");
  assert.deepEqual(JSON.parse(await readFile(target, "utf8")), {
    generatedAt: "new",
    count: 2,
  });
});

test("a failed write leaves the previous file intact and no temp behind", async (t) => {
  const dir = await scratch(t);
  const target = join(dir, "cities.json");
  await writeJsonAtomic(target, { count: 7 });

  const circular = { count: 8 };
  circular.self = circular;

  await assert.rejects(() => writeJsonAtomic(target, circular));

  assert.deepEqual(JSON.parse(await readFile(target, "utf8")), { count: 7 });
  assert.deepEqual(await readdir(dir), ["cities.json"]);
});

test("writeIfChanged ignores generatedAt but rewrites on real change", async (t) => {
  const dir = await scratch(t);
  const target = join(dir, "cities.json");

  const first = await writeIfChanged(target, { generatedAt: "2026-01-01", count: 1 });
  const same = await writeIfChanged(target, { generatedAt: "2026-01-02", count: 1 });
  const changed = await writeIfChanged(target, { generatedAt: "2026-01-03", count: 2 });

  assert.equal(first, true);
  assert.equal(same, false);
  assert.equal(changed, true);
  assert.deepEqual(JSON.parse(await readFile(target, "utf8")), {
    generatedAt: "2026-01-03",
    count: 2,
  });
});

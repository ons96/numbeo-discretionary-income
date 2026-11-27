// Fetches city pages and writes a shard file.
//
//   node scraper/crawl-cities.mjs --shard=0 --shards=8
//   node scraper/crawl-cities.mjs --limit=20 --out=/tmp/test.json
//
// Existing records in data/cities.json are reused when they are younger than
// --max-age-days, so a weekly run only refetches what has gone stale.

import { readFile, mkdir } from "node:fs/promises";
import { get } from "./lib/http.mjs";
import { writeJsonAtomic } from "./lib/store.mjs";
import { parseCityPage } from "./lib/parse.mjs";

const BASE = "https://www.numbeo.com";
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.length ? v.join("=") : "true"];
  })
);

const SHARDS = Number(args.shards || 1);
const SHARD = Number(args.shard || 0);
const MAX_AGE_DAYS = Number(args["max-age-days"] || 7);
const LIMIT = args.limit ? Number(args.limit) : Infinity;
const BUDGET = args.budget ? Number(args.budget) : Infinity;
const OUT = args.out || (SHARDS > 1 ? `data/shard-${SHARD}.json` : "data/pages.json");
const REUSE = args.reuse || "data/pages.json";
const ONLY_COUNTRIES = args.countries ? args.countries.split(",").map((s) => s.trim()).filter(Boolean) : null;
const NICE = "NumbeoDiscretionaryIncome/1.0 (+https://github.com/ons96/numbeo-discretionary-income)";

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0);
}

const key = (country, city) => `${country}||${city}`;

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return fallback;
  }
}

async function main() {
  // Prefer the full Numbeo list, but the dataset we already rank is enough to
  // start: it gives (country, city) pairs without a 235-request list crawl.
  const lists = await readJson("data/lists.json", null);
  const seed = await readJson("data/cities.json", { cities: [] });

  let pairs = [];
  if (lists) {
    for (const c of lists.countries) {
      if (ONLY_COUNTRIES && !ONLY_COUNTRIES.includes(c.name)) continue;
      for (const city of c.cities) pairs.push({ country: c.name, city });
    }
  } else {
    for (const c of seed.cities || []) {
      if (!c.city || !c.country) continue;
      if (ONLY_COUNTRIES && !ONLY_COUNTRIES.includes(c.country)) continue;
      pairs.push({ country: c.country, city: c.city });
    }
    log(`data/lists.json missing, using ${pairs.length} cities from data/cities.json`);
  }

  if (SHARDS > 1) {
    pairs = pairs.filter((p) => hash(key(p.country, p.city)) % SHARDS === SHARD);
  }

  const existing = await readJson(REUSE, { cities: [] });
  const cache = new Map((existing.cities || []).map((r) => [r.key || key(r.country, r.city), r]));

  const cutoff = Date.now() - MAX_AGE_DAYS * 86400000;
  const todo = [];
  for (const p of pairs) {
    const hit = cache.get(key(p.country, p.city));
    const fresh = hit && hit.ok && hit.scrapedAt && Date.parse(hit.scrapedAt) > cutoff;
    if (!fresh) todo.push({ ...p, last: hit && hit.scrapedAt ? Date.parse(hit.scrapedAt) : -1 });
  }

  // never scraped first, then whatever has been waiting longest; cities that
  // numbeo ranks (they are the ones with enough data to be meaningful) jump
  // the queue so the very first runs produce a useful page.
  const ranked = new Set();
  const idx = await readJson("data/indices.json", { cities: [] });
  for (const r of idx.cities || []) {
    const i = (r.name || "").lastIndexOf(",");
    if (i === -1) continue;
    ranked.add(`${r.name.slice(i + 1).trim()}||${r.name.slice(0, i).trim()}`);
  }
  const rankOf = (p) => (ranked.has(key(p.country, p.city)) ? 0 : 1);

  todo.sort(
    (a, b) =>
      rankOf(a) - rankOf(b) ||
      a.last - b.last ||
      a.country.localeCompare(b.country) ||
      a.city.localeCompare(b.city)
  );

  const budgeted = todo.slice(0, Number.isFinite(BUDGET) ? BUDGET : todo.length);

  log(
    `shard ${SHARD}/${SHARDS}: ${pairs.length} cities, ${pairs.length - todo.length} fresh, ` +
      `${todo.length} stale, fetching ${budgeted.length} this run`
  );

  const records = [];
  let done = 0;
  let failures = 0;
  let streak = 0;
  let blocked = false;
  const started = Date.now();
  const queue = budgeted.slice(0, Number.isFinite(LIMIT) ? LIMIT : budgeted.length);

  async function worker() {
    while (queue.length) {
      const p = queue.shift();
      const url =
        `${BASE}/cost-of-living/city_result.jsp?country=${encodeURIComponent(p.country)}` +
        `&city=${encodeURIComponent(p.city)}&displayCurrency=USD`;
      const res = await get(url);
      done++;
      let rec;
      if (res.ok && res.body.length > 2000) {
        const parsed = parseCityPage(res.body, res.url);
        const slug = (res.url.split("/in/")[1] || "").split("?")[0] || null;
        rec = {
          key: key(p.country, p.city),
          country: p.country,
          city: p.city,
          name: parsed.city || p.city,
          slug,
          ok: true,
          scrapedAt: new Date().toISOString(),
          dataDate: parsed.dataDate,
          rent: parsed.rent,
          salary: parsed.salary,
          singleExpenses: parsed.singleExpenses,
          family4Expenses: parsed.family4Expenses,
          hasData: parsed.hasData,
        };
        streak = 0;
      } else {
        failures++;
        streak++;
        rec = {
          key: key(p.country, p.city),
          country: p.country,
          city: p.city,
          ok: false,
          status: res.status,
          error: res.error || `HTTP ${res.status}`,
          scrapedAt: new Date().toISOString(),
        };
        log(`  ! ${p.country} / ${p.city}: ${rec.error}`);
        if (res.blocked) {
          console.log("::warning::numbeo is rate limiting this runner - stopping this shard");
          blocked = true;
          queue.length = 0;
          return;
        }
        if (streak >= 6) {
          console.log("::warning::6 consecutive failures - looks like we are blocked; stopping this shard early");
          blocked = true;
          queue.length = 0;
          return;
        }
      }
      records.push(rec);

      if (done % 25 === 0 || queue.length === 0) {
        const elapsed = (Date.now() - started) / 1000;
        const rate = done / elapsed;
        const eta = Math.round(queue.length / rate / 60);
        await flush();
        log(`  ${done}/${done + queue.length} (${failures} failed) ${rate.toFixed(1)}/s eta ${eta}m`);
      }
    }
  }

  // Write after every batch, not only at the end: a cancel, a timeout or a
  // block used to discard the whole run (150 pages were lost that way once).
  const flush = async () => {
    const merged = new Map();
    for (const hit of cache.values()) merged.set(hit.key || key(hit.country, hit.city), hit);
    for (const r of records) merged.set(r.key, r);
    const cities = [...merged.values()].sort((a, b) => String(a.key).localeCompare(String(b.key)));
    await mkdir("data", { recursive: true });
    await writeJsonAtomic(OUT, { generatedAt: new Date().toISOString(), header: NICE, count: cities.length, cities });
    return cities.length;
  };

  const workers = Array.from({ length: Number(process.env.CONCURRENCY || 2) }, worker);
  await Promise.all(workers);

  // keep the fresh ones we skipped too, so a shard file is self-contained
  const fetchedKeys = new Set(records.map((r) => r.key));
  for (const p of pairs) {
    const k = key(p.country, p.city);
    if (fetchedKeys.has(k)) continue;
    const hit = cache.get(k);
    if (hit) records.push(hit);
  }
  records.sort((a, b) => a.key.localeCompare(b.key));

  const total = await flush();
  log(`wrote ${OUT}: ${total} records, ${failures} failures${blocked ? " (stopped early: blocked)" : ""}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

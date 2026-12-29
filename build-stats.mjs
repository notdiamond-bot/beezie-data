// Counts every pull on Beezie's Solana claws and writes the Data tab's numbers.
//
//   node build-stats.mjs
//
// The counting is the site's own (api/_stats.js), run against files instead of a
// database. Each claw keeps a mark — the newest pull counted — so a run only adds
// pulls it hasn't counted; finished days are never touched again. Totals per UTC
// day live in kv/, the finished periods the Data tab shows in data/.

import { writeFileSync, mkdirSync } from 'node:fs';
import { fetchAllClaws, CHAIN_KEYS } from './src/chains.js';
import { BEEZIE_HEADERS } from './api/_headers.js';
import { FEED_CHAINS, recentClawPulls } from './api/_pulls.js';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { addPulls, catchUp, dayKey, mergeDay, newPulls, readMarks, summariseDays } from './api/_stats.js';
import { recountSettled } from './recount.mjs';
import { readState } from './api/_store.js';
import { currentNames, withBase } from './api/_names.js';
import { applyPaid, paidPlays, paidSince, playerDiscounts } from './api/_paid.js';

// This runs on every workflow run (every five minutes): it counts the pulls it hasn't
// counted yet and rewrites every summary. The summaries are published as a single
// replaced commit on the `snapshots` branch (see the workflow), so rewriting them this
// often adds nothing to the repository's history.

const started = Date.now();
const { claws } = await fetchAllClaws({
  chainKeys: CHAIN_KEYS.filter((key) => FEED_CHAINS.includes(key)),
  headers: BEEZIE_HEADERS,
});
if (!claws.length) {
  console.log('Beezie returned no claws; nothing counted this time');
  process.exit(0);
}

// Once only: the days stored before pulls were given time to settle (recount.mjs).
// If it can't be done in full it changes nothing, and the next run tries again.
try {
  const done = await recountSettled();
  if (done) console.log(`recounted ${done.slabs} slabs over ${done.days} days`);
} catch (error) {
  console.log(`recount not done: ${error.message}`);
}

// A first run backfills a few claws at a time, so go round until all are counted. A
// claw whose feed can't be read that far back stays uncounted however often it is
// asked, so once two passes in a row change nothing the rest is left for the next run.
const LIMIT_MS = 20 * 60_000;
let left = Infinity;
let idle = 0;
for (let pass = 1; pass <= 40 && idle < 2 && Date.now() - started < LIMIT_MS; pass += 1) {
  const { added, pending, errors } = await catchUp(claws);
  idle = !added && pending >= left ? idle + 1 : 0;
  left = pending;
  console.log(`pass ${pass}: ${pending} claws still to count${errors?.length ? `, errors: ${errors.join('; ')}` : ''}`);
  if (!pending) break;
}

const marks = await readMarks();
const registry = Object.values(marks?.claws || {});
// A recount that hasn't reached every Solana claw yet would publish a partial picture:
// keep the last published summaries and finish on the next run. (Base claws are
// not counted from the feed — their history is imported — so they don't hold this up.)
const uncounted = registry.filter((claw) => claw.blockchain === 'solana' && !marks?.[claw.key]);
if (uncounted.length) {
  console.log(`${uncounted.length} Solana claws not counted yet; keeping the published summaries`);
  process.exit(0);
}
const retired = registry.filter((claw) => claw.retired).map((claw) => claw.key);
const paused = registry.filter((claw) => claw.paused).map((claw) => claw.key);

const DAY = 86_400_000;
const now = Date.now();
const dayOf = (at) => new Date(at).toISOString().slice(0, 10);
const today = Date.parse(dayOf(now));
mkdirSync(new URL('./data/', import.meta.url), { recursive: true });

// A day's totals: what is counted in kv/ (Solana), with Base's saved day from base-days/
// (see import-base.mjs) merged in. Base is finished and kept in its own files; it is
// only combined here, in memory, when a summary is built.
const baseDay = (day) => {
  const file = new URL(`./base-days/${day}.json`, import.meta.url);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
};
// The pulls too new to be stored (see SETTLE_MS): added to each period as the
// feed has them now, so the figures stay current, and counted afresh next run.
// A slab still undecided shows as kept here, as it does on the Claw Log.
const unsettled = {};
await Promise.all(
  registry
    .filter((claw) => FEED_CHAINS.includes(claw.blockchain) && !claw.retired && marks[claw.key])
    .map(async (claw) => {
      const mark = marks[claw.key];
      let pulls = null;
      for (const size of [600, 2000, 6000]) {
        pulls = await recentClawPulls(claw, size, now).catch(() => null);
        if (!pulls || pulls.length < size || pulls[pulls.length - 1].at <= mark.at) break;
      }
      if (pulls) addPulls(unsettled, claw, newPulls(pulls, mark).fresh);
    })
);
async function loadDays(fromAt, toAt) {
  const out = [];
  for (let at = Date.parse(dayOf(fromAt)); at <= toAt; at += DAY) {
    const day = dayOf(at);
    const stored = await readState(dayKey(day), null);
    const base = baseDay(day);
    // Copied: merging may hold on to what it is given, and each period reads it.
    const fresh = unsettled[day] ? structuredClone(unsettled[day]) : null;
    if (!stored && !base && !fresh) continue;
    let merged = stored || { claws: {}, players: {}, names: {}, partial: [] };
    if (base) merged = mergeDay(merged, base);
    if (fresh) merged = mergeDay(merged, fresh);
    out.push({ day, ...merged });
  }
  return out;
}

const write = (name, body) => writeFileSync(new URL(`./data/${name}`, import.meta.url), JSON.stringify(body));

// The last 24 hours as they ran, read straight from each claw's feed.
const since = now - DAY;
const daysMap = {};
const recentPulls = [];
// The same 24 hours by the clock hour, for the 24H chart: the first and last are part
// hours. Each hour's pulls go through addPulls, so the money is worked out one way only.
const HOUR = 3_600_000;
const firstHour = Math.floor(since / HOUR) * HOUR;
const hourly = Array.from({ length: Math.floor((now - firstHour) / HOUR) + 1 }, (_, i) => ({
  at: firstHour + i * HOUR,
  revenue: 0,
  paid: 0,
  pulls: 0,
  byChain: {},
  pullsByChain: {},
}));
function addHours(claw, pulls) {
  const groups = new Map();
  for (const pull of pulls) {
    const i = Math.floor((pull.at - firstHour) / HOUR);
    if (!groups.has(i)) groups.set(i, []);
    groups.get(i).push(pull);
  }
  for (const [i, group] of groups) {
    const row = hourly[i];
    if (!row) continue;
    const counted = {};
    addPulls(counted, claw, group);
    for (const day of Object.values(counted)) {
      for (const c of Object.values(day.claws)) {
        row.revenue += c.revenue;
        row.paid += c.swapPaid + c.keptFmv;
        row.pulls += c.slabs;
        row.byChain[c.chain] = (row.byChain[c.chain] || 0) + c.revenue;
        row.pullsByChain[c.chain] = (row.pullsByChain[c.chain] || 0) + c.slabs;
      }
    }
  }
}
await Promise.all(
  registry
    .filter((claw) => FEED_CHAINS.includes(claw.blockchain) && (marks[claw.key]?.at || 0) >= since)
    .map(async (claw) => {
      let pulls = null;
      for (const size of [2000, 6000, 20_000]) {
        pulls = await recentClawPulls(claw, size, now).catch(() => null);
        if (!pulls || pulls.length < size || pulls[pulls.length - 1].at <= since) break;
      }
      if (!pulls) return;
      const recent = pulls.filter((pull) => pull.at >= since);
      for (const pull of recent) recentPulls.push(pull);
      addPulls(daysMap, claw, recent);
      addHours(claw, recent);
    })
);

// Usernames as they are now, by wallet (see api/_names.js).
const solana = registry.filter((claw) => claw.blockchain === 'solana');
const storedDays = async () => {
  const out = [];
  for (let at = Date.parse('2026-07-01T00:00:00Z'); at <= now; at += DAY) {
    const stored = await readState(dayKey(dayOf(at)), null);
    if (stored) out.push({ day: dayOf(at), names: stored.names });
  }
  return out;
};
const { current, renames } = await currentNames(solana, recentPulls, solana.find((claw) => !claw.retired && !claw.paused), storedDays);
// Base's players too, joined to their Solana wallets by Beezie account.
const BASE_NAMES = new URL('./base-names.json', import.meta.url);
const names = withBase(current, existsSync(BASE_NAMES) ? JSON.parse(readFileSync(BASE_NAMES, 'utf8')) : {});
// Every username change seen, newest first.
write('username-changes.json', { updatedAt: now, changes: [...renames].reverse() });

// The calendar periods: the last N UTC days, today so far included.
// 365 is ALL: a year, or back to Base's first day once that is further.
const FIRST_DAY = readdirSync(new URL('./base-days/', import.meta.url)).filter((f) => f.endsWith('.json')).sort()[0]?.slice(0, 10);
const firstAt = Math.min(today - 364 * DAY, Date.parse(FIRST_DAY) || Infinity);
for (const days of [1, 7, 30, 91, 182, 365]) {
  const fromAt = days === 365 ? firstAt : today - (days - 1) * DAY;
  const found = await loadDays(fromAt, today);
  // Real prices where they were read (promos, discounts): see paid.mjs.
  const periodDays = found.map((d) => d.day);
  const priced = paidPlays(periodDays);
  const summary = summariseDays(found, retired, paused, playerDiscounts(priced), names);
  applyPaid(summary, priced);
  summary.actualPricesFrom = paidSince(periodDays);
  const { allPlayers, ...lean } = summary;
  // The full player list is its own file: the page loads it only when someone searches
  // or asks for more, so the summary a viewer always downloads stays small.
  write(`players-${days}.json`, { updatedAt: now, allPlayers });
  write(`summary-${days}.json`, {
    days,
    from: dayOf(fromAt),
    to: dayOf(today),
    updatedAt: now,
    caughtUpAt: marks?.caughtUpAt || now,
    backfillPending: 0,
    first: found[0]?.day || null,
    since: FIRST_DAY || null,
    rolling: false,
    snapshot: true,
    summary: lean,
  });
}

// The last 24 hours' summary, from the pulls read above.
const rolling = Object.keys(daysMap).sort().map((day) => ({ day, ...daysMap[day] }));
const rollingPriced = paidPlays([dayOf(since), dayOf(now)], since);
const rollingSummary = summariseDays(rolling, retired, paused, playerDiscounts(rollingPriced), names);
rollingSummary.hourly = hourly.map((h) => ({ ...h, paid: Math.round(h.paid * 100) / 100 }));
applyPaid(rollingSummary, rollingPriced);
rollingSummary.actualPricesFrom = paidSince([dayOf(since), dayOf(now)]);
const { allPlayers: rollingPlayers, ...rollingLean } = rollingSummary;
write('players-24h.json', { updatedAt: now, allPlayers: rollingPlayers });
write('summary-24h.json', {
  days: 1,
  from: dayOf(since),
  to: dayOf(now),
  updatedAt: now,
  caughtUpAt: now,
  backfillPending: 0,
  first: rolling[0]?.day || null,
  since: FIRST_DAY || null,
  rolling: true,
  snapshot: true,
  summary: rollingLean,
});
// Every play from the last eight days whose real price differed from list, for the
// Claw Log: { '<claw>|<wallet>|<at>': [paid, list, slabs, credits?] }. Small: only the
// exceptions (below list, or paid with Beezie credits: the fourth figure).
const recentDays = Array.from({ length: 8 }, (_, i) => dayOf(now - i * DAY));
write('paid-recent.json', {
  updatedAt: now,
  from: paidSince([...recentDays].reverse()),
  plays: Object.fromEntries(paidPlays(recentDays).map((p) => [p.id, [p.paid, p.list, p.n, ...(p.credits ? [p.credits] : [])]])),
});
console.log(`done in ${Math.round((Date.now() - started) / 1000)}s`);
process.exit(0);

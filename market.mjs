// Every sale on Beezie's marketplace, read from Solana, for the site's Market tab.
//
//   HELIUS_RPC_URL=<solana rpc> node market.mjs
//
// Each run lists the marketplace program's transactions since the last one read
// (one call), reads each (one credit; a few hundred a day), and keeps the sales:
// kv/market/<month>.json, card names in kv/market_cards.json, progress in
// kv/market_state.json. Nothing is asked of Beezie: sales and card names come
// from the chain, and player names from the pulls already counted.
//
// It then writes data/market.json (every sale) and data/market-recent.json (the
// newest, which the page re-reads), published with the summaries. They are written
// even when the node can't be reached, from what is already kept.
//
// A first run reads the program's whole history, MARKET_MAX_TX at a time.
//
// The same reads feed the marketplace log and the open listings (marketLog.mjs).
// Two things cost calls of their own, so only the workflow's own step asks for them:
//   MARKET_BACKFILL=250         older transactions to read this run, for the log
//   MARKET_RECONCILE_S=900      check the open listings against the chain this often
// MARKET_LOG_FROM is the date the log starts at: by default before the program's first
// transaction (July 22, 2026). Nothing older is read for it.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { openLog } from './marketLog.mjs';
import { MARKET_PROGRAM, readCardName, readSales } from './marketTx.mjs';

const RPC = process.env.HELIUS_RPC_URL;
const MAX_TX = Number(process.env.MARKET_MAX_TX) || 600;
const REQUESTS_PER_SECOND = Number(process.env.MARKET_RPS) || 8; // under the plan's 10
const BACKFILL = Number(process.env.MARKET_BACKFILL) || 0;
const BACKFILL_MS = Number(process.env.MARKET_BACKFILL_MS) || 60_000;
const RECONCILE_MS = (Number(process.env.MARKET_RECONCILE_S) || 0) * 1000;
const LOG_FROM = Date.parse(process.env.MARKET_LOG_FROM || '2026-07-01T00:00:00Z');
const SAVE_EVERY = 200;
const RECENT = 150;

const here = (path) => new URL(path, import.meta.url);
const STATE = here('./kv/market_state.json');
const CARDS = here('./kv/market_cards.json');
const MONTHS = here('./kv/market/');
const readJson = (url, fallback) => (existsSync(url) ? JSON.parse(readFileSync(url, 'utf8')) : fallback);
const writeWhole = (url, value) => {
  const tmp = new URL(`${url.href}.tmp`);
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, url);
};
mkdirSync(MONTHS, { recursive: true });
mkdirSync(here('./data/'), { recursive: true });

let calls = 0;
let lastAt = 0;
async function rpc(method, params) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const wait = lastAt + 1000 / REQUESTS_PER_SECOND - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastAt = Date.now();
    calls += 1;
    const res = await fetch(RPC, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(20_000),
    }).catch(() => null);
    if (!res || res.status === 429 || res.status >= 500) {
      // A node that says how long to wait is believed.
      const asked = Number(res?.headers.get('retry-after')) * 1000 || 0;
      await new Promise((r) => setTimeout(r, Math.max(asked, 1000 * (attempt + 1))));
      continue;
    }
    const body = await res.json();
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
  }
  throw new Error(`${method}: the node kept refusing`);
}

// month -> { sales: [[at, mint, seller, buyer, price, kind, signature, ix]] }
const months = new Map(
  readdirSync(MONTHS)
    .filter((f) => /^\d{4}-\d{2}\.json$/.test(f))
    .map((f) => [f.slice(0, 7), readJson(new URL(f, MONTHS))])
);
const state = readJson(STATE, { lastSig: null, readThrough: 0 });
const cards = readJson(CARDS, {});
const seen = new Set([...months.values()].flatMap((m) => m.sales.map((s) => `${s[6]}:${s[7]}`)));

// The log never stands in the way of the sales: without it they are read as before,
// and what it missed is a gap it fills later.
let log = null;
const withLog = (what, run) => {
  try {
    return log && run(log);
  } catch (error) {
    console.log(`market log: ${what} failed: ${error.message}`);
    log = null;
  }
};
try {
  log = openLog({ root: new URL('./', import.meta.url), rpc, from: LOG_FROM });
} catch (error) {
  console.log(`market log: not opened: ${error.message}`);
}
withLog('starting', (l) => l.begin(state.lastSig, state.readThrough));

function keep(signature, sale) {
  const id = `${signature}:${sale.ix}`;
  if (seen.has(id)) return false;
  seen.add(id);
  const month = new Date(sale.at).toISOString().slice(0, 7);
  if (!months.has(month)) months.set(month, { sales: [] });
  months.get(month).sales.push([sale.at, sale.mint, sale.seller, sale.buyer, sale.price, sale.kind, signature, sale.ix]);
  months.get(month).changed = true;
  return true;
}

function save() {
  for (const [month, held] of months) {
    if (!held.changed) continue;
    held.sales.sort((a, b) => a[0] - b[0]);
    writeWhole(new URL(`${month}.json`, MONTHS), { sales: held.sales });
    delete held.changed;
  }
  withLog('saving', (l) => l.save(state.lastSig, state.readThrough));
  writeWhole(STATE, state);
}

async function readNew() {
  // Newest first from the node, back to the last one read.
  const found = [];
  let before;
  for (;;) {
    const batch = await rpc('getSignaturesForAddress', [
      MARKET_PROGRAM,
      { limit: 1000, ...(before ? { before } : {}), ...(state.lastSig ? { until: state.lastSig } : {}) },
    ]);
    found.push(...batch);
    if (batch.length < 1000) break;
    before = batch[batch.length - 1].signature;
  }
  const oldestFirst = found.reverse();
  const todo = oldestFirst.slice(0, MAX_TX);
  let read = 0;
  let added = 0;
  for (const entry of todo) {
    if (!entry.err) {
      const tx = await rpc('getTransaction', [entry.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]);
      // Not served yet: stop here, so it is read next time rather than missed.
      if (!tx) break;
      for (const sale of readSales(tx)) if (keep(entry.signature, sale)) added += 1;
      withLog('reading', (l) => l.take(entry.signature, tx));
    }
    state.lastSig = entry.signature;
    state.readThrough = entry.blockTime * 1000;
    read += 1;
    if (read % SAVE_EVERY === 0) {
      save();
      console.log(`  ${read}/${todo.length} read, ${added} sales`);
    }
  }
  // How much of the history is still to be read (0 once caught up).
  state.behind = oldestFirst.length - read;
  save();
  console.log(`market: ${read} transactions read, ${added} new sales, ${state.behind} still to read`);
}

async function nameCards() {
  const wanted = [...new Set([...months.values()].flatMap((m) => m.sales.map((s) => s[1])))].filter((mint) => !(mint in cards));
  for (let i = 0; i < wanted.length; i += 100) {
    const mints = wanted.slice(i, i + 100);
    const { value } = await rpc('getMultipleAccounts', [mints, { encoding: 'base64' }]);
    // A card since redeemed has no name left on chain: the page looks it up.
    mints.forEach((mint, n) => (cards[mint] = readCardName(value[n]?.data?.[0])));
  }
  if (wanted.length) writeWhole(CARDS, cards);
}

// The log's own reads, after the sales are in: a failure here costs them nothing.
async function extendLog() {
  if (!log) return;
  const step = (run) => run().catch((error) => console.log(`market log: stopped early: ${error.message}`));
  // Before the check, so that it covers what this adds.
  if (BACKFILL) await step(async () => log?.backfill(BACKFILL, BACKFILL_MS));
  if (RECONCILE_MS && !state.behind && Date.now() - (log.state.check?.at || 0) >= RECONCILE_MS) {
    await step(async () => {
      const chain = await log.askChain();
      await readNew(); // so the log reaches at least as far as what the chain just said
      if (!state.behind) log?.settle(chain);
    });
  }
  await step(async () => log?.nameCards(cards));
}

// Usernames from the pulls already counted, which are kept under each wallet's
// first ten characters. A wallet not here is looked up by the page.
function knownNames() {
  const names = {};
  for (const dir of ['./base-days/', './kv/']) {
    if (!existsSync(here(dir))) continue;
    for (const file of readdirSync(here(dir)).filter((f) => /\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()) {
      Object.assign(names, readJson(new URL(file, here(dir)), {}).names || {});
    }
  }
  return names;
}

// Wallets and cards are listed once and referred to by position, which roughly
// halves the file. A sale: [at, card, seller, buyer, price, offer?, signature].
function pack(sales, names, behind) {
  const wallets = new Map();
  const mints = new Map();
  const indexOf = (map, key) => (map.has(key) ? map.get(key) : map.set(key, map.size).size - 1);
  const rows = sales.map(([at, mint, seller, buyer, price, kind, signature]) => [
    at,
    indexOf(mints, mint),
    indexOf(wallets, seller),
    indexOf(wallets, buyer),
    price,
    kind === 'offer' ? 1 : 0,
    signature,
  ]);
  return {
    updatedAt: Date.now(),
    readThrough: state.readThrough,
    behind,
    cards: [...mints.keys()].map((mint) => [mint, cards[mint] || null]),
    wallets: [...wallets.keys()].map((wallet) => [wallet, names[wallet.slice(0, 10)] || null]),
    sales: rows,
  };
}

if (RPC) {
  let reached = false;
  try {
    await readNew();
    await nameCards();
    reached = true;
  } catch (error) {
    save();
    console.log(`market: stopped early: ${error.message}`);
  }
  if (reached) {
    await extendLog();
    save();
  }
} else {
  console.log('HELIUS_RPC_URL not set; publishing the sales already kept');
}

// Newest first.
const all = [...months.values()].flatMap((m) => m.sales).sort((a, b) => b[0] - a[0]);
const names = knownNames();
const behind = state.behind || 0;
writeWhole(here('./data/market.json'), pack(all, names, behind));
writeWhole(here('./data/market-recent.json'), pack(all.slice(0, RECENT), names, behind));
console.log(`market: ${all.length} sales published; ${calls} calls`);
withLog('publishing', (l) => l.publish({ known: cards, names, readThrough: state.readThrough, unread: behind }));

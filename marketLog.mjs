// The marketplace log: every listing, price change, delisting, offer and sale, kept
// from the same reads market.mjs makes for the sales, and the open listings.
//
//   kv/market_log/<month>.json   the log, cards and wallets by position, oldest first
//   kv/market_log_state.json     where it has read to, and what is still missing
//   kv/market_log_cards.json     names of cards that have never been sold
//
// The log is one unbroken stretch up to the newest transaction read, less any
// `gaps`: stretches not read yet, each filled from its newest end, a limited
// number of transactions a run. What came before the first run, back to `from`, is the
// first gap; a run that was lost becomes another, so nothing is missed for good.
//
// `from` is the fixed date the log starts at (by default before the program's first
// transaction, so all of it). Nothing older is read, and nothing kept is ever dropped as
// time passes; an earlier date later on opens a gap for the stretch it adds. A card listed
// before the start, or in a stretch not read yet, is still for sale: those come from the
// chain (below), and the ones untouched since the start are the log's starting point.
//
// Which cards are for sale follows from the log. Now and then it is checked against
// the listings the program itself holds: where they differ the chain wins, and the
// difference is kept in the state and printed.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { MARKET_PROGRAM, readCardName } from './marketTx.mjs';
import { LISTING_SIZE, readEvents, readListing } from './marketEvents.mjs';

const DAY = 86_400_000;
const SETTLING = 60_000; // a listing touched this recently may differ from the chain only by timing
const GIVE_UP_AFTER = 5; // runs that ask for a transaction the node never serves
const keyOf = (row) => `${row.mint}|${row.actor}`;

export const PUBLISH_DAYS = 30;
export const PUBLISH_RECENT = 300;

/** Rows as a file: cards and wallets listed once and referred to by position. */
export function packRows(rows) {
  const lists = { cards: new Map(), wallets: new Map() };
  const at = (map, item) => (map.has(item) ? map.get(item) : map.set(item, map.size).size - 1);
  const events = rows.map((r) => [
    r.at,
    r.kind,
    at(lists.cards, r.mint),
    at(lists.wallets, r.actor),
    r.price,
    r.other ? at(lists.wallets, r.other) : null,
    r.signature,
    ...(r.kind === 'reprice' && 'old' in r ? [r.old] : []),
  ]);
  return { cards: [...lists.cards.keys()], wallets: [...lists.wallets.keys()], events };
}

export function unpackRows({ cards, wallets, events }) {
  return events.map(([at, kind, card, actor, price, other, signature]) => ({
    at, kind, mint: cards[card], actor: wallets[actor], price, other: other === null ? null : wallets[other], signature,
  }));
}

/**
 * What the log says is for sale: Map of `mint|seller` to a listing, and when each
 * was last touched. Fills in, on the rows, a price change's `old` price and a
 * delisting's asking price. `listedAt` and `firstPrice` are null for a listing
 * made before the log's history reaches. `standing`: listings already there, as they
 * stood, when the log starts.
 */
export function openListings(rows, standing = []) {
  const open = new Map(standing.map((l) => [`${l.mint}|${l.seller}`, l]));
  const touched = new Map();
  for (const row of rows) {
    if (row.kind.startsWith('offer') && row.kind !== 'offer-sale') continue;
    const id = keyOf(row);
    const held = open.get(id);
    touched.set(id, row.at);
    if (row.kind === 'list') {
      open.set(id, { mint: row.mint, seller: row.actor, price: row.price, listedAt: row.at, firstPrice: row.price, changedAt: row.at });
    } else if (row.kind === 'reprice') {
      row.old = held?.price ?? null;
      open.set(id, { ...(held || { mint: row.mint, seller: row.actor, listedAt: null, firstPrice: null }), price: row.price, changedAt: row.at });
    } else {
      if (row.kind === 'delist') row.price = held?.price ?? null;
      open.delete(id);
    }
  }
  return { open, touched };
}

/**
 * The log's open listings against the chain's, read at `at`. Returns the corrections
 * to lay over the log (`set`, `drop`) and the `differences` in words. A listing
 * touched since just before the read is left to the log.
 */
export function compareListings({ open, touched }, chain, at) {
  const set = [];
  const drop = [];
  const differences = [];
  const settled = (id) => !(touched.get(id) > at - SETTLING);
  const onChain = new Map(chain.map((l) => [`${l.mint}|${l.seller}`, l]));
  for (const [id, l] of onChain) {
    if (!settled(id) || l.listedAt > at - SETTLING) continue;
    const held = open.get(id);
    if (held && held.price === l.price && held.listedAt !== null) continue;
    set.push(l);
    if (!held) differences.push([l.mint, l.seller, 'only on chain', null, l.price, l.listedAt]);
    else if (held.price !== l.price) differences.push([l.mint, l.seller, 'price', held.price, l.price, l.listedAt]);
  }
  for (const [id, held] of open) {
    if (onChain.has(id) || !settled(id)) continue;
    drop.push([held.mint, held.seller]);
    differences.push([held.mint, held.seller, 'only in the log', held.price, null, held.listedAt]);
  }
  return { at, set, drop, differences };
}

/** The log's open listings with the last check's corrections, newest first. */
export function correctedListings({ open, touched }, check) {
  const listings = new Map(open);
  const stands = (id) => !(touched.get(id) > check.at - SETTLING);
  for (const [mint, seller] of check?.drop || []) if (stands(`${mint}|${seller}`)) listings.delete(`${mint}|${seller}`);
  for (const l of check?.set || []) {
    const id = `${l.mint}|${l.seller}`;
    if (!stands(id)) {
      // Changed since, but only the chain knows when it was listed.
      const held = listings.get(id);
      if (held && held.listedAt === null) listings.set(id, { ...held, listedAt: l.listedAt, firstPrice: l.listedAt === l.changedAt ? l.price : null });
      continue;
    }
    // A price that never changed is the first one; otherwise only the log can say.
    const held = open.get(id);
    listings.set(id, { ...l, firstPrice: held?.firstPrice ?? l.firstPrice ?? (l.listedAt === l.changedAt ? l.price : null) });
  }
  return [...listings.values()].sort((a, b) => (b.listedAt ?? b.changedAt) - (a.listedAt ?? a.changedAt));
}

const readJson = (url, fallback) => (existsSync(url) ? JSON.parse(readFileSync(url, 'utf8')) : fallback);

/**
 * `root` holds kv/ and data/; `rpc` is market.mjs's, so all reads share one pace;
 * `from` (ms) is where the log starts.
 */
export function openLog({ root, rpc, from, say = console.log }) {
  const here = (path) => new URL(path, root);
  const MONTHS = here('./kv/market_log/');
  const STATE = here('./kv/market_log_state.json');
  const CARDS = here('./kv/market_log_cards.json');
  const writeWhole = (url, value) => {
    const tmp = new URL(`${url.href}.tmp`);
    writeFileSync(tmp, JSON.stringify(value));
    renameSync(tmp, url);
  };
  mkdirSync(MONTHS, { recursive: true });

  const months = new Map(
    readdirSync(MONTHS)
      .filter((f) => /^\d{4}-\d{2}\.json$/.test(f))
      .sort()
      .map((f) => [f.slice(0, 7), { rows: unpackRows(readJson(new URL(f, MONTHS))) }])
  );
  const state = readJson(STATE, { newest: null, newestAt: 0, gaps: [], unknown: {}, skipped: [], check: null, standing: [] });
  const cards = readJson(CARDS, {});
  const have = new Set([...months.values()].flatMap((m) => m.rows.map((r) => r.signature)));
  let fresh = [];

  /** One transaction's events, or [] if the log already has it. */
  function parse(signature, tx) {
    if (have.has(signature)) return [];
    let read;
    try {
      read = readEvents(tx);
    } catch (error) {
      read = { events: [], unknown: [`unreadable: ${error.message}`] };
    }
    for (const what of read.unknown) {
      const seen = (state.unknown[what] ||= { count: 0, first: signature });
      seen.count += 1;
      say(`market log: not understood: ${what} in ${signature}`);
    }
    if (read.events.length) have.add(signature);
    return read.events.map((event) => ({ ...event, signature }));
  }

  /** Files rows given oldest first; `older` ones go before what a month holds already. */
  function file(rows, older) {
    const byMonth = new Map();
    for (const row of rows) {
      const month = new Date(row.at).toISOString().slice(0, 7);
      if (!byMonth.has(month)) byMonth.set(month, []);
      byMonth.get(month).push(row);
    }
    for (const [month, more] of byMonth) {
      const held = months.get(month) || { rows: [] };
      // The sort keeps the order of rows in the same second.
      held.rows = (older ? [...more, ...held.rows] : [...held.rows, ...more]).sort((a, b) => a.at - b.at);
      held.changed = true;
      months.set(month, held);
    }
  }

  /** The log now starts earlier than it did: what lies between is still to read. */
  function startEarlier() {
    const rows = allRows();
    // The history's own gap, if still open, now simply ends later.
    if (!state.gaps.some((gap) => !gap.until)) {
      const oldest = rows[0];
      state.gaps.unshift({
        before: oldest?.signature ?? state.newest, at: oldest?.at ?? state.newestAt, included: Boolean(oldest), until: null, untilAt: 0, left: null,
      });
    }
    // A listing made or changed since the new start is for the log to tell, once read.
    // Until then it is shown as it stands now, like any the log doesn't reach.
    const kept = state.standing.filter((l) => l.changedAt < from);
    const moved = new Map(state.standing.filter((l) => l.changedAt >= from).map((l) => [`${l.mint}|${l.seller}`, l]));
    if (moved.size) {
      const shown = correctedListings(openListings(rows, state.standing), state.check);
      state.check.set.push(...shown.filter((l) => moved.get(`${l.mint}|${l.seller}`)?.listedAt === l.listedAt));
      state.standing = kept;
    }
  }

  /** Before new transactions are read: whatever lies between the log and `lastSig` is a gap. */
  function begin(lastSig, lastAt) {
    if (state.newest && from < (state.from ?? Infinity)) startEarlier();
    state.from = from;
    if (lastSig && lastSig !== state.newest && lastAt >= Math.max(state.newestAt, from)) {
      state.gaps.push({ before: lastSig, at: lastAt, included: false, until: state.newest, untilAt: state.newestAt, left: null });
    }
    state.newest = lastSig;
    state.newestAt = lastAt;
  }

  function take(signature, tx) {
    if (tx.blockTime * 1000 < from) return;
    fresh.push(...parse(signature, tx));
  }

  function save(lastSig, lastAt) {
    file(fresh, false);
    fresh = [];
    state.newest = lastSig;
    state.newestAt = lastAt;
    for (const [month, held] of months) {
      if (!held.changed) continue;
      writeWhole(new URL(`${month}.json`, MONTHS), packRows(held.rows.map(({ old, ...row }) => (row.kind === 'delist' ? { ...row, price: null } : row))));
      delete held.changed;
    }
    writeWhole(STATE, state);
  }

  const listed = (gap, limit, before = gap.before) =>
    rpc('getSignaturesForAddress', [MARKET_PROGRAM, { limit, before, ...(gap.until ? { until: gap.until } : {}) }]);

  /** Fills the newest gap, for at most `most` transactions or `ms`. */
  async function backfill(most, ms) {
    const stopAt = Date.now() + ms;
    let read = 0;
    while (state.gaps.length && read < most && Date.now() < stopAt) {
      const gap = state.gaps[state.gaps.length - 1];
      const oldest = Math.max(gap.untilAt, from);
      if (gap.left === null || gap.oldest !== oldest) {
        let count = gap.included ? 0 : 1;
        for (let before = gap.before; ; ) {
          const page = await listed(gap, 1000, before);
          const wanted = page.filter((e) => e.blockTime * 1000 >= oldest);
          count += wanted.length;
          if (page.length < 1000 || wanted.length < page.length) break;
          before = page[page.length - 1].signature;
        }
        gap.left = count;
        gap.oldest = oldest;
      }
      const limit = Math.min(1000, most - read);
      const page = await listed(gap, limit);
      const todo = gap.included ? page : [{ signature: gap.before, blockTime: gap.at / 1000, err: null }, ...page];
      const found = []; // newest first, as the node lists them
      let stopped = false;
      try {
        for (const entry of todo) {
          if (entry.blockTime * 1000 < oldest) {
            gap.over = true;
            break;
          }
          if (Date.now() >= stopAt || read >= most) {
            stopped = true;
            break;
          }
          if (!entry.err && !have.has(entry.signature)) {
            const tx = await rpc('getTransaction', [entry.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]);
            read += 1;
            if (!tx) {
              gap.misses = (gap.misses || 0) + 1;
              if (gap.misses < GIVE_UP_AFTER) {
                stopped = true;
                break;
              }
              state.skipped.push(entry.signature);
              say(`market log: never served, skipped: ${entry.signature}`);
            } else found.push(parse(entry.signature, tx));
          }
          gap.misses = 0;
          gap.before = entry.signature;
          gap.included = true;
          gap.at = entry.blockTime * 1000;
          gap.left = Math.max(0, gap.left - 1);
        }
      } finally {
        file(found.reverse().flat(), true);
      }
      if (gap.over || (!stopped && page.length < limit)) state.gaps.pop();
      if (stopped) break;
    }
    if (read) say(`market log: ${read} older transactions read, ${behind()} still to read`);
  }

  const behind = () => state.gaps.reduce((n, gap) => n + (gap.left ?? 1), 0);
  /** From here on the log has everything: `from` once there are no gaps. */
  const completeFrom = () => Math.max(from, ...state.gaps.map((gap) => gap.at));
  const allRows = () => [...months.keys()].sort().flatMap((month) => months.get(month).rows);

  /** The program's own listings (10 credits). Read new transactions between `ask` and `settle`. */
  async function askChain() {
    const at = Date.now();
    const accounts = await rpc('getProgramAccounts', [MARKET_PROGRAM, { encoding: 'base64', filters: [{ dataSize: LISTING_SIZE }] }]);
    return { at, listings: accounts.map((a) => readListing(a.account.data[0])).filter(Boolean) };
  }

  function settle(chain) {
    let derived = openListings(allRows(), state.standing);
    if (!chain.listings.length && derived.open.size) {
      say('market log: the node gave no listings at all; the check is left for next time');
      return;
    }
    // Open now and not touched since before the log starts: that is how it stood then.
    const known = new Set((state.standing ||= []).map((l) => `${l.mint}|${l.seller}`));
    const more = chain.listings.filter((l) => l.changedAt < from && !known.has(`${l.mint}|${l.seller}`));
    if (more.length) {
      state.standing.push(...more.map((l) => ({ ...l, firstPrice: l.listedAt === l.changedAt ? l.price : null })));
      derived = openListings(allRows(), state.standing);
    }
    const result = compareListings(derived, chain.listings, chain.at);
    // Listings older than the log so far are expected to be missing, not a disagreement.
    const since = completeFrom();
    const differences = result.differences.filter(([, , , , , listedAt]) => (listedAt ?? 0) >= since);
    const older = result.differences.length - differences.length;
    state.check = { at: chain.at, chain: chain.listings.length, log: derived.open.size, set: result.set, drop: result.drop, differences: differences.slice(0, 20) };
    say(`market log: ${chain.listings.length} listings on chain, ${derived.open.size} in the log, ${differences.length} disagreements${older ? `, ${older} from before the log's reach` : ''}`);
    for (const d of differences.slice(0, 20)) say(`market log: disagreement: ${d.join(' ')}`);
  }

  /** Names for cards the sales never needed, `calls` hundred at a time. */
  async function nameCards(known, calls = 10) {
    const missing = new Set();
    for (const month of [...months.keys()].sort().reverse()) for (const row of months.get(month).rows) if (!(row.mint in known) && !(row.mint in cards)) missing.add(row.mint);
    for (const l of state.check?.set || []) if (!(l.mint in known) && !(l.mint in cards)) missing.add(l.mint);
    const wanted = [...missing].slice(0, calls * 100);
    for (let i = 0; i < wanted.length; i += 100) {
      const mints = wanted.slice(i, i + 100);
      const { value } = await rpc('getMultipleAccounts', [mints, { encoding: 'base64' }]);
      mints.forEach((mint, n) => (cards[mint] = readCardName(value[n]?.data?.[0])));
    }
    if (wanted.length) writeWhole(CARDS, cards);
  }

  /** Writes data/listings.json, data/market-log*.json. */
  function publish({ known, names, readThrough, unread }) {
    const rows = allRows();
    const derived = openListings(rows, state.standing);
    const nameOf = (mint) => known[mint] || cards[mint] || null;
    const user = (wallet) => [wallet, names[wallet.slice(0, 10)] || null];
    const head = { updatedAt: Date.now(), readThrough, behind: unread + behind(), completeFrom: completeFrom() };

    const sellers = new Map();
    const listings = correctedListings(derived, state.check).map((l) => {
      if (!sellers.has(l.seller)) sellers.set(l.seller, sellers.size);
      return [l.mint, nameOf(l.mint), sellers.get(l.seller), l.price, l.listedAt, l.firstPrice, l.changedAt];
    });
    writeWhole(here('./data/listings.json'), { ...head, checkedAt: state.check?.at ?? null, wallets: [...sellers.keys()].map(user), listings });

    const write = (name, some, more = {}) => {
      const packed = packRows(some);
      writeWhole(here(`./data/${name}.json`), { ...head, ...more, cards: packed.cards.map((mint) => [mint, nameOf(mint)]), wallets: packed.wallets.map(user), events: packed.events });
    };
    const newest = rows.slice().reverse();
    write('market-log', newest.filter((r) => r.at >= head.updatedAt - PUBLISH_DAYS * DAY), { months: [...months.keys()].sort() });
    write('market-log-recent', newest.slice(0, PUBLISH_RECENT));
    for (const [month, held] of months) write(`market-log-${month}`, held.rows.slice().reverse());
    say(`market log: ${rows.length} events, ${listings.length} listings published, ${behind()} older transactions to read`);
  }

  return { state, begin, take, save, backfill, behind, askChain, settle, nameCards, publish };
}

// Each player's username as Beezie has it now, by full wallet address.
//
// The stored days hold the name a player had when their pulls were counted, so
// someone who renames keeps the old one there until they play again, and shows
// as two players if they use two wallets. Beezie's feed puts the wallet's current
// name on every pull it ever made, so names are taken from it: from the pages each
// run reads anyway (anyone who played in the last day), and once a day from every
// claw's whole history (everyone else).
//
// Matched on the whole address only. A wallet with no name now, or one the feed
// doesn't list, keeps the name it was counted under.
//
// Every change of name is logged: { wallet, from, to, at, after }. Beezie doesn't say
// when a name was changed, so these are the two moments it came between: `at`, when
// the new name was first seen, and `after`, when the old one last was. A few minutes
// apart for someone playing, up to a day for someone who isn't. Changes from before
// the log began (Dec 25) were worked out from every saved version of the day files,
// which go back to Oct 25 (rebuild-renames.py).

import { fetchClawPulls } from './_pulls.js';
import { readState, writeState } from './_store.js';
import { walletId } from './_stats.js';
import { SPECULATE_WALLET, ARENA_WALLET } from '../src/speculate.js';

export const NAMES_KEY = 'beezie:player:names';
export const RENAMES_KEY = 'beezie:player:renames';
// When the last run read the feed, so a change since then is known to be since then.
const READ_KEY = 'beezie:player:names:read';
const FULL_EVERY_MS = 24 * 3_600_000;
const RETRY_MS = 3_600_000;
// Deep enough for a claw's whole history; the feed stops at the end by itself.
const WHOLE = 600_000;

// Two platforms' shared wallets: not players, and named by us.
const PLATFORMS = new Set([SPECULATE_WALLET, ARENA_WALLET]);
// Nov 12 to 27 were counted afresh on Nov 28 (recount.mjs), with the names of that day.
const RECOUNTED = ['2026-11-12', '2026-11-28'];

/**
 * Take the names off `pulls` into `names` ({ wallet: name }); the newest pull's name
 * wins. Returns whether any changed; a wallet that had another name goes in `log`,
 * with `lastSeen(wallet)`, when its old name was last read, as `after`.
 */
export function noteNames(names, pulls, log = [], now = Date.now(), lastSeen = () => undefined) {
  const seen = new Set();
  let changed = false;
  for (const pull of [...pulls].sort((a, b) => b.at - a.at)) {
    if (!pull.wallet || !pull.player || seen.has(pull.wallet)) continue;
    seen.add(pull.wallet);
    if (names[pull.wallet] === pull.player) continue;
    if (names[pull.wallet] && !PLATFORMS.has(pull.wallet)) {
      const after = lastSeen(pull.wallet);
      log.push({ wallet: pull.wallet, from: names[pull.wallet], to: pull.player, at: now, ...(after ? { after } : {}) });
    }
    names[pull.wallet] = pull.player;
    changed = true;
  }
  return changed;
}

/** { short id used in the stored days: current name }, leaving out any short id two wallets share. */
export function namesById(names) {
  const owner = {};
  const out = {};
  for (const [wallet, name] of Object.entries(names)) {
    const id = walletId(wallet);
    if (owner[id] && owner[id] !== wallet) {
      delete out[id];
      continue;
    }
    owner[id] = wallet;
    out[id] = name;
  }
  return out;
}

/**
 * The changes already in the stored days, oldest first: `days` is [{ day, names }]
 * in order, `names` each wallet's name now. Only for ids that are one known wallet.
 */
export function pastRenames(days, names, now = Date.now()) {
  const wallets = {};
  for (const wallet of Object.keys(names)) (wallets[walletId(wallet)] ||= []).push(wallet);
  const last = {};
  const log = [];
  const see = (id, name, at) => {
    if (wallets[id]?.length !== 1 || !name || PLATFORMS.has(wallets[id][0])) return;
    const had = last[id];
    if (had && had.name !== name) log.push({ wallet: wallets[id][0], from: had.name, to: name, at, after: had.at });
    last[id] = { name, at };
  };
  for (const { day, names: had } of days) {
    const named = day >= RECOUNTED[0] && day < RECOUNTED[1] ? RECOUNTED[1] : day;
    for (const [id, name] of Object.entries(had || {})) see(id, name, Date.parse(`${named}T00:00:00Z`));
  }
  for (const [wallet, name] of Object.entries(names)) see(walletId(wallet), name, now);
  return log.sort((a, b) => a.at - b.at);
}

/**
 * The current names, brought up to date from `recent` (pulls already read this
 * run) and, once a day, from the whole history of `claws`. `via` is a live claw:
 * a retired one has no page of its own to ask through. `history` gives the stored
 * days, asked for once, to start the log. Resolves to { current, renames }.
 */
export async function currentNames(claws, recent, via, history = async () => [], now = Date.now(), read = fetchClawPulls) {
  const state = (await readState(NAMES_KEY, null)) || { fullAt: 0, triedAt: 0, names: {} };
  const found = [];
  let renames = await readState(RENAMES_KEY, null);
  // A wallet with a pull older than the last run was read by it, under its old name;
  // any other was last read with the whole history.
  const lastRead = await readState(READ_KEY, 0);
  const wholeAt = state.fullAt;
  const readThen = new Set(recent.filter((pull) => pull.at < lastRead - 60_000).map((pull) => pull.wallet));
  let changed = noteNames(state.names, recent, found, now, (wallet) => (readThen.has(wallet) ? lastRead : wholeAt));
  await writeState(READ_KEY, now);
  if (via && now - state.fullAt > FULL_EVERY_MS && now - state.triedAt > RETRY_MS) {
    state.triedAt = now;
    changed = true;
    const whole = (claw) => read(claw, WHOLE, { via }).catch(() => null);
    const histories = await Promise.all(claws.map(whole));
    const all = histories.every(Boolean);
    const pulls = histories.flatMap((history) => history || []);
    noteNames(state.names, pulls, found, now, () => wholeAt);
    if (all) state.fullAt = now;
  }
  if (changed) await writeState(NAMES_KEY, state);
  // Started only once every wallet's name is known, so no change is missed.
  if (!renames && state.fullAt) {
    renames = pastRenames(await history(), state.names, now);
    await writeState(RENAMES_KEY, renames);
  } else if (renames && found.length) {
    renames.push(...found);
    await writeState(RENAMES_KEY, renames);
  }
  return { current: namesById(state.names), renames: renames || [] };
}

/**
 * The current names with Base's players added. `base` is base-names.json: each Base
 * wallet's username, looked up once (Base is closed), and the Solana wallet on the
 * same Beezie account where there is one, whose name now is used so that a rename
 * keeps the two together. Wallets are the short ids of the stored days.
 */
export function withBase(current, base) {
  const out = { ...current };
  for (const [id, entry] of Object.entries(base || {})) {
    const [name, solana] = Array.isArray(entry) ? entry : [entry];
    if (!out[id]) out[id] = (solana && current[solana]) || name;
  }
  return out;
}

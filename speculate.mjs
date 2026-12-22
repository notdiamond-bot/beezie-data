// Who played Speculate's claw plays.
//
//   node speculate.mjs
//
// Speculate players pay in USDC on Elysium (Kinetiq's chain), to a wallet that
// Speculate runs for its Beezie claws (one wallet for all four; the amount, the
// claw's price times the pulls, says which); seconds later that wallet's play shows up
// on Solana, from one shared wallet, as "Speculate user". So the Solana side
// cannot tell players apart, but the Elysium side can: the sender of each
// payment is the player's own wallet.
//
// This reads those payments (public RPC, no key) and writes data/speculate.json,
// which the workflow publishes on the `paid` branch with the labels:
//   { updatedAt, readThrough, payers: [address], pay: [[unix seconds, payer index, USDC paid]],
//     names: { address: username } }
// The site pairs each payment with the Solana play that follows it, of the same
// price (about two seconds later, never more than nine in a week of checks).
//
// Usernames come from speculate-names.json, copied by hand from Speculate's public
// leaderboard (shortened addresses, `0x1520…a39c`): a script cannot read it.
//
// State: kv/speculate_state.json (where reading stopped), kv/speculate_pay.json.
// A first run goes back BACKFILL_S; a long stretch is read CHUNKS_PER_RUN blocks
// at a time, oldest first, until caught up.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const RPC = process.env.ELYSIUM_RPC_URL || 'https://rpc.elysium.kinetiq.xyz';
const USDC = '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
// Speculate's wallet, and the claws it offers: price in USDC and most pulls in a
// play (speculate.today/api/beezie/claws). A play of n pulls pays n times the price;
// a payment of any other size (a refund, a transfer) is not a play.
const OPERATOR = '0xF0E97AD8501d6CCC063693A1c4c98FD2Bb50a691';
const CLAWS = [
  { key: 'solana:20', priceUsd: 30, max: 4 }, // Wildcard
  { key: 'solana:23', priceUsd: 50, max: 10 }, // Silver
  { key: 'solana:21', priceUsd: 100, max: 5 }, // Titanium
  { key: 'solana:22', priceUsd: 500, max: 3 }, // Grail+ Platinum
];
const PLAY_SIZES = new Set(CLAWS.flatMap((c) => Array.from({ length: c.max }, (_, i) => (i + 1) * c.priceUsd * 1e6)));

const KEEP_S = 8 * 86_400;
const BACKFILL_S = 8 * 86_400;
const CHUNK = 100_000;
const CHUNKS_PER_RUN = 12;
const BLOCK_S = 0.17;

const STATE = new URL('./kv/speculate_state.json', import.meta.url);
const PAY = new URL('./kv/speculate_pay.json', import.meta.url);
const OUT = new URL('./data/speculate.json', import.meta.url);
mkdirSync(new URL('./kv/', import.meta.url), { recursive: true });
mkdirSync(new URL('./data/', import.meta.url), { recursive: true });
const readJson = (url, fallback) => (existsSync(url) ? JSON.parse(readFileSync(url, 'utf8')) : fallback);
const writeWhole = (url, text) => {
  const tmp = new URL(`${url.href}.tmp`);
  writeFileSync(tmp, text);
  renameSync(tmp, url);
};

async function rpc(method, params) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const res = await fetch(RPC, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (!res || res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      continue;
    }
    const body = await res.json();
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result;
  }
  throw new Error(`${method}: the node kept refusing`);
}

const pad = (address) => `0x${'0'.repeat(24)}${address.slice(2).toLowerCase()}`;
const blockTimes = new Map();
async function timeOf(block) {
  if (!blockTimes.has(block)) blockTimes.set(block, parseInt((await rpc('eth_getBlockByNumber', [`0x${block.toString(16)}`, false])).timestamp, 16));
  return blockTimes.get(block);
}

// `--from-saved`: no reading, only the file from what was saved last run. The
// workflow's first publish of each run needs it: a fresh checkout has no
// data/speculate.json, and publishing without one would take it off the branch.
const savedOnly = process.argv.includes('--from-saved');

try {
  const head = savedOnly ? 0 : parseInt(await rpc('eth_blockNumber', []), 16);
  const headAt = savedOnly ? Math.floor(Date.now() / 1000) : await timeOf(head);
  const state = readJson(STATE, { from: {} });
  const held = readJson(PAY, { pay: {} });

  const list = (held.pay[OPERATOR] ||= []);
  if (savedOnly && !list.length) process.exit(0);
  let from = state.from[OPERATOR] ?? head - Math.round(BACKFILL_S / BLOCK_S);
  for (let n = 0; !savedOnly && n < CHUNKS_PER_RUN && from <= head; n += 1) {
    const to = Math.min(from + CHUNK - 1, head);
    const logs = await rpc('eth_getLogs', [
      { address: USDC, topics: [TRANSFER, null, pad(OPERATOR)], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` },
    ]);
    const plays = logs.filter((log) => PLAY_SIZES.has(parseInt(log.data, 16)));
    // A few at a time: a backfill reads a block's time for each payment.
    for (let i = 0; i < plays.length; i += 8) {
      await Promise.all(
        plays.slice(i, i + 8).map(async (log) => {
          list.push([await timeOf(parseInt(log.blockNumber, 16)), `0x${log.topics[1].slice(-40)}`, log.transactionHash, parseInt(log.data, 16) / 1e6]);
        })
      );
    }
    from = to + 1;
    state.from[OPERATOR] = from;
  }
  // Oldest first, each payment once, only what a play can still be paired with.
  const seen = new Set();
  held.pay[OPERATOR] = list
    .filter((p) => p[0] > headAt - KEEP_S && !seen.has(p[2]) && seen.add(p[2]))
    .sort((a, b) => a[0] - b[0]);

  const payers = [];
  const index = new Map();
  const pay = held.pay[OPERATOR].map(([t, payer, , amount]) => {
    if (!index.has(payer)) index.set(payer, payers.push(payer) - 1);
    return [t, index.get(payer), amount];
  });
  const known = readJson(new URL('./speculate-names.json', import.meta.url), {});
  const names = {};
  for (const payer of payers) {
    const shown = `${payer.slice(0, 6)}…${payer.slice(-4)}`;
    if (known[shown]) names[payer] = known[shown];
  }
  // Reading is complete only up to the newest block of the last chunk handled.
  const caughtUp = savedOnly || state.from[OPERATOR] > head;
  // From saved state, reading is complete only as far as the last run got.
  const readThrough = caughtUp ? headAt : await timeOf(state.from[OPERATOR]);
  if (!savedOnly) {
    writeWhole(PAY, JSON.stringify(held));
    writeWhole(STATE, JSON.stringify(state));
  }
  writeWhole(OUT, JSON.stringify({ updatedAt: Date.now(), readThrough, payers, pay, names }));
  console.log(`speculate: ${pay.length} payments, ${payers.length} players, ${Object.keys(names).length} named, ${caughtUp ? 'caught up' : 'catching up'}`);
} catch (error) {
  console.log(`speculate: skipped (${error.message})`);
}

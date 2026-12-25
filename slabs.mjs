// Every slab in each live claw, Commons and Base included, for the claw pages,
// and the hits pulled since the last restock.
//
//   node slabs.mjs <dir> <log-window.json>
//
// Beezie's API lists only a machine's hits. The rest are read from Solana: each
// claw's wallet holds its slabs. The chain has no values, so a slab's is the one
// it had when last pulled, from Beezie's feed.
//
// The node is asked for a list only when ours no longer adds up: pulls since the
// last list are taken off it here, and it is read again after a refill or when it
// drifts from the stock Beezie shows. (Ten credits a list.)
//
// <dir> is what the last run left. A new runner starts from the copy on the
// `paid` branch, which is replaced on every publish and so keeps no history.
//   slabs.json       { updatedAt, claws: { key: { at, held, low, base, unknown, gone } } }
//   slabs-<id>.json  { key, at, slabs: [[tokenId, name, value|null], …] }
//   slab-values.json { tokenId: [value, pulled at] }   (this script's own)

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { fetchAllClaws, tierOf } from './src/chains.js';
import { BEEZIE_HEADERS } from './api/_headers.js';
import { fetchClawPulls } from './api/_pulls.js';

const REPO = 'notdiamond-bot/beezie-data';
const CORE = 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d'; // Metaplex Core, which the slabs are
const FIRST_READ = 15_000; // pulls per claw, once, to learn values
const DRIFT = 5;
const RELIST_MS = 10 * 60_000;
const HITS = new Set(['medium', 'high', 'grails']);

/** The name out of an asset's bytes: key, owner, update authority, then the name. */
export function nameOf(base64) {
  const b = Buffer.from(base64, 'base64');
  const at = 33 + (b[33] === 0 ? 1 : 33);
  if (b.length < at + 4) return null;
  const n = b.readUInt32LE(at);
  return n > 0 && n <= 200 && b.length >= at + 4 + n ? b.toString('utf8', at + 4, at + 4 + n) : null;
}

/** A list with the pulls made since it was read taken off. Swapped slabs go back into a Grail+ claw. */
export function takeOff(slabs, pulls, since, reusable) {
  const out = new Set(pulls.filter((p) => p.at > since && !(reusable && p.status === 'swapped')).map((p) => p.tokenId));
  return out.size ? slabs.filter(([id]) => !out.has(id)) : slabs;
}

/** The Common and Base part of a claw: how many, and what those with a known value are worth. */
export function summarise(slabs, claw) {
  const hits = new Set(Object.values(claw.grailsRaw || {}).flat().map((i) => i.tokenId));
  const sum = { low: [], base: [], unknown: 0 };
  for (const [id, , value] of slabs) {
    if (hits.has(id)) continue;
    if (value == null) sum.unknown += 1;
    else (value >= claw.priceRanges?.fromLow ? sum.low : sum.base).push(value);
  }
  const stats = (v) => (v.length ? { n: v.length, min: Math.min(...v), max: Math.max(...v), avg: Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 100) / 100 } : { n: 0 });
  return { low: stats(sum.low), base: stats(sum.base), unknown: sum.unknown };
}

async function listSlabs(wallet) {
  const res = await fetch(process.env.HELIUS_RPC_URL || 'https://api.mainnet-beta.solana.com', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'getProgramAccounts',
      params: [CORE, { encoding: 'base64', dataSlice: { offset: 0, length: 270 }, filters: [{ memcmp: { offset: 0, bytes: '2' } }, { memcmp: { offset: 1, bytes: wallet } }] }],
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = await res.json();
  if (!Array.isArray(body.result)) throw new Error(body.error?.message || `node answered ${res.status}`);
  return body.result.map((a) => [a.pubkey, nameOf(a.account.data[0])]);
}

async function restore(dir) {
  const tmp = mkdtempSync(`${tmpdir()}/slabs-restore-`);
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const url = process.env.SLABS_FROM || `https://github.com/${REPO}.git`;
        execFileSync('git', ['clone', '-q', '--depth', '1', '--branch', 'paid', url, `${tmp}/${attempt}`], { timeout: 20_000, stdio: 'pipe' });
        const from = `${tmp}/${attempt}/data`;
        const files = readdirSync(from).filter((name) => /^slab(s|s-\d+|-values)\.json$/.test(name));
        for (const name of files) JSON.parse(readFileSync(`${from}/${name}`, 'utf8'));
        // slabs.json last: it is what says the set is here.
        for (const name of files.sort((a, b) => (a === 'slabs.json') - (b === 'slabs.json'))) copyFileSync(`${from}/${name}`, `${dir}/${name}`);
        return;
      } catch (error) {
        if (attempt === 3) throw new Error(`the last lists could not be read back: ${String(error.stderr || error.message).trim()}`);
        await new Promise((r) => setTimeout(r, 2000 * attempt));
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function main(dir, windowFile) {
  mkdirSync(dir, { recursive: true });
  const read = (name) => (existsSync(`${dir}/${name}`) ? JSON.parse(readFileSync(`${dir}/${name}`, 'utf8')) : null);
  const write = (name, body) => {
    writeFileSync(`${dir}/.tmp`, JSON.stringify(body));
    renameSync(`${dir}/.tmp`, `${dir}/${name}`);
  };

  const now = Date.now();
  const window = JSON.parse(readFileSync(windowFile, 'utf8'));
  const { claws: all } = await fetchAllClaws({ chainKeys: ['solana'], headers: BEEZIE_HEADERS });
  const claws = all.filter((c) => c.status === 'active' && c.contractAddress);

  // A new runner: everything the last one published, or nothing. Half a set (one
  // file refused, 25 Dec) would be published in place of the whole one.
  if (!existsSync(`${dir}/slabs.json`)) await restore(dir);

  const values = read('slab-values.json') || {};
  // Values for slabs last pulled from claws whose feeds are gone (written once, by
  // hand). Anything the feeds say later replaces them.
  const seed = JSON.parse(readFileSync(new URL('./slab-values-seed.json', import.meta.url), 'utf8'));
  for (const [id, value] of Object.entries(seed)) values[id] ||= value;
  const before = read('slabs.json')?.claws || {};
  const learn = (pulls) => {
    for (const p of pulls) if (p.itemValue > 0 && !(values[p.tokenId]?.[1] >= p.at)) values[p.tokenId] = [p.itemValue / 1e6, p.at];
  };
  const inWindow = new Map(claws.map((c) => [c.key, []]));
  for (const p of window.pulls) inWindow.get(p.key)?.push(p);
  learn(window.pulls);

  const out = {};
  for (const claw of claws) {
    const prev = before[claw.key];
    const restockAt = claw.reusable ? 0 : window.restocks?.[claw.key] || 0;
    let pulls = inWindow.get(claw.key);
    // First sight of a claw, or a gap longer than the window: read its feed back.
    if (!prev || prev.at < window.since) {
      const feed = await fetchClawPulls(claw, FIRST_READ).catch(() => null);
      if (!feed) {
        if (prev) out[claw.key] = prev;
        continue;
      }
      learn(feed);
      pulls = feed;
    }

    const gone = new Map((prev?.gone || []).filter(([, at]) => at >= restockAt).map((g) => [g[0], g]));
    for (const p of pulls) {
      const value = p.itemValue / 1e6;
      if (!restockAt || p.at < restockAt || !HITS.has(tierOf(value, claw.priceRanges)) || gone.get(p.tokenId)?.[1] >= p.at) continue;
      const payout = Math.round(p.swapValue * (1 - (claw.swapFeePct || 0) / 100)) / 1e6;
      gone.set(p.tokenId, [p.tokenId, p.at, tierOf(value, claw.priceRanges), payout, value]);
    }

    const file = read(`slabs-${claw.id}.json`);
    let listedAt = prev?.listedAt || 0;
    let slabs = file ? takeOff(file.slabs, pulls, listedAt, claw.reusable) : null;
    const off = slabs ? Math.abs(slabs.length - claw.clawStockCount) : Infinity;
    if (off > DRIFT || (off > 0 && now - listedAt > RELIST_MS)) {
      try {
        slabs = await listSlabs(claw.contractAddress);
        listedAt = now;
        console.log(`slabs: ${claw.key} listed ${slabs.length}, stock ${claw.clawStockCount}`);
      } catch (error) {
        console.log(`slabs: ${claw.key} not listed: ${error.message}`);
      }
    }
    if (!slabs) continue;
    // Beezie's own current value for a hit; else the slab's last.
    const listed = new Map(Object.values(claw.grailsRaw || {}).flat().map((i) => [i.tokenId, i.fmv]));
    // A last value outside the claw's own range is out of date: below its cheapest
    // slab, or in the hit range on one Beezie doesn't list as a hit.
    const { fromBase = 0, fromMedium = Infinity } = claw.priceRanges || {};
    const last = (id) => (values[id]?.[0] >= fromBase && values[id][0] < fromMedium ? values[id][0] : null);
    slabs = slabs.map(([id, name]) => [id, name, listed.get(id) ?? last(id)]).sort((a, b) => (b[2] ?? -1) - (a[2] ?? -1));
    write(`slabs-${claw.id}.json`, { key: claw.key, at: now, slabs });
    out[claw.key] = { at: now, listedAt, held: slabs.length, ...summarise(slabs, claw), gone: [...gone.values()].sort((a, b) => b[1] - a[1]) };
  }
  // A claw closed for its restock keeps its last entry.
  write('slab-values.json', values);
  write('slabs.json', { updatedAt: now, claws: { ...before, ...out } });
  console.log(`slabs: ${Object.keys(out).length} claws, ${Object.keys(values).length} values, ${Math.round((Date.now() - now) / 100) / 10}s`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await main(process.argv[2], process.argv[3]);

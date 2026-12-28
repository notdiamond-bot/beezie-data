// The marketplace log, on real transactions (fixtures/market-tx.json: one of each
// instruction the program has, trimmed to what the readers use) and against a
// stand-in node. Run: node test/market-log.test.mjs
import { execFile } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fromBase58, readEvents, readListing, toBase58 } from '../marketEvents.mjs';
import { compareListings, correctedListings, openListings, packRows, unpackRows } from '../marketLog.mjs';
import { MARKET_PROGRAM, readSales } from '../marketTx.mjs';

let failed = 0;
const check = (name, ok) => {
  console.log(`${ok ? '  ok ' : 'FAIL '}${name}`);
  if (!ok) failed += 1;
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// A real listing account.
const LISTING_ACCOUNT = '2iAySSuGGjoB/3JdCpiaNxcx83Mi6llPNkIaRcGgjrcUsGnK6YMN+CtigDhdDaoQ/vPMMooZHJQH1pqqykhPCOP6V3QItJBQP8mFHQAnLLPcGyBDxLIPLD7PgfBsMv75/kbgVpTbNgekh9LvDHw4Nlbvv7WKAfdmuFXqaGzSSHOwUr37jjb3PslAxvp6877brTo9ZfNqq8l0MbG75MLS9uDkfKYCA0UvXWEAtMQEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHD54WoAAAAAcPnhagAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==';
const root = fileURLToPath(new URL('../', import.meta.url));
const real = JSON.parse(readFileSync(new URL('./fixtures/market-tx.json', import.meta.url)));
const kindsOf = (name) => readEvents(real[name]).events.map((e) => e.kind).join();

// --- one transaction ---
check('base58 both ways', [MARKET_PROGRAM, '11111111111111111111111111111111'].every((a) => toBase58(fromBase58(a)) === a));
const expected = {
  CreateListing: 'list', UpdateListing: 'reprice', CancelListing: 'delist', CancelListingByAuthority: 'delist', BuyListing: 'sale',
  CreateBid: 'offer', CancelBid: 'offer-cancel', CancelBidByAuthority: 'offer-cancel', CloseExpiredBid: 'offer-expired',
  AcceptBid: 'offer-sale', 'AcceptBid+listed': 'offer-sale', 'several:CreateBid+AcceptBid': 'offer,offer-sale', 'several:CancelListing+AcceptBid': 'offer-sale',
};
for (const [name, kinds] of Object.entries(expected)) check(`${name} is ${kinds}`, kindsOf(name) === kinds);
check('every fixture is understood', Object.values(real).every((tx) => readEvents(tx).unknown.length === 0));
const settings = JSON.parse(readFileSync(new URL('./fixtures/market-settings-tx.json', import.meta.url)));
check('the program\'s settings are known, and nothing for the log', Object.keys(settings).length === 2 && Object.values(settings).every((tx) => same(readEvents(tx), { events: [], unknown: [] })));
const bought = readEvents(real.BuyListing).events[0];
check('a sale has price, seller and buyer', bought.price === 138 && bought.actor.startsWith('2P2zoRNM') && bought.other.startsWith('FUGJdM1P'));
check('a listing has its price', readEvents(real.CreateListing).events[0].price === 75);
check('an offer taken back shows the refund', readEvents(real.CancelBid).events[0].price === 110);
check('a listing taken down by Beezie names who did', readEvents(real.CancelListingByAuthority).events[0].other.startsWith('2TEWDVeD') && readEvents(real.CancelListing).events[0].other === null);
check('sales match the Market tab\'s reader', Object.values(real).every((tx) => same(
  readSales(tx).map((s) => [s.at, s.mint, s.seller, s.buyer, s.price, s.kind === 'offer']),
  readEvents(tx).events.filter((e) => e.kind.endsWith('sale')).map((e) => [e.at, e.mint, e.actor, e.other, e.price, e.kind === 'offer-sale'])
)));
check('a failed transaction is nothing', readEvents({ ...real.BuyListing, meta: { ...real.BuyListing.meta, err: {} } }).events.length === 0);

const altered = (change) => {
  const tx = structuredClone(real.UpdateListing);
  change(tx);
  return readEvents(tx);
};
const isMarket = (i) => i.programId === MARKET_PROGRAM;
const renamed = altered((tx) => {
  tx.transaction.message.instructions.find(isMarket).data = toBase58(Buffer.from('0102030405060708', 'hex'));
  tx.meta.logMessages = tx.meta.logMessages.map((l) => l.replace('UpdateListing', 'PauseMarket'));
});
check('a new instruction is reported by name', renamed.unknown.join() === 'PauseMarket');
check('one that says nothing is reported', altered((tx) => (tx.meta.innerInstructions = [])).unknown.join() === 'update_listing gave no event');
check('a new event is reported', altered((tx) => {
  const step = tx.meta.innerInstructions.flatMap((g) => g.instructions).find(isMarket);
  const data = fromBase58(step.data);
  data[9] ^= 255;
  step.data = toBase58(data);
}).unknown.some((u) => u.startsWith('event ')));

// --- open listings ---
const row = (at, kind, price, mint = 'm', actor = 's') => ({ at, kind, mint, actor, price, other: null, signature: `${at}` });
const T = 1_000_000_000;
const life = [row(T, 'list', 10), row(T + 1, 'reprice', 8), row(T + 2, 'reprice', 7)];
const held = openListings(life);
check('a listing keeps its first price', same([...held.open.values()], [{ mint: 'm', seller: 's', price: 7, listedAt: T, firstPrice: 10, changedAt: T + 2 }]));
check('a price change has the old price', life[1].old === 10 && life[2].old === 8);
const ended = [...life, row(T + 3, 'delist', null)];
check('a delisting ends it, at its asking price', openListings(ended).open.size === 0 && ended[3].price === 7);
check('so does an offer accepted, but not an offer', openListings([...life, row(T + 3, 'offer-sale', 5)]).open.size === 0 && openListings([...life, row(T + 3, 'offer', 5), row(T + 4, 'offer-expired', 5)]).open.size === 1);
check('listed again starts over', openListings([...ended, row(T + 9, 'list', 20)]).open.get('m|s').firstPrice === 20);
check('someone else\'s listing of the card is their own', openListings([...life, row(T + 3, 'delist', null, 'm', 'x')]).open.size === 1);

const chainOne = { mint: 'm', seller: 's', price: 7, listedAt: T, changedAt: T + 2 };
const later = T + 600_000;
check('agreeing with the chain changes nothing', (({ set, drop, differences }) => !set.length && !drop.length && !differences.length)(compareListings(held, [chainOne], later)));
const wrong = compareListings(held, [{ ...chainOne, price: 5 }, { ...chainOne, mint: 'n', changedAt: T }], later);
const fixed = correctedListings(held, wrong);
check('the chain wins', wrong.differences.length === 2 && fixed.find((l) => l.mint === 'm').price === 5 && fixed.find((l) => l.mint === 'n').firstPrice === 7);
check('the first price stays the log\'s', fixed.find((l) => l.mint === 'm').firstPrice === 10);
check('a listing gone from the chain goes', correctedListings(held, compareListings(held, [], later)).length === 0);
check('one just touched is left to the log', compareListings(held, [], T + 1000).drop.length === 0);
const relisted = openListings([...life, row(later + 5, 'delist', null), row(later + 9, 'list', 30)]);
check('a correction lapses when the listing changes', correctedListings(relisted, { ...compareListings(held, [], later) })[0]?.price === 30);
check('rows survive a file', same(unpackRows(packRows(life.map(({ old, ...r }) => r))), life.map(({ old, ...r }) => r)));
const account0 = readListing(LISTING_ACCOUNT);
check('a listing account is read', account0.price === 80 && account0.listedAt === Date.parse('2026-10-28T13:32:32Z') && account0.changedAt === account0.listedAt);
check('a listing account that isn\'t one is null', readListing('') === null && readListing(Buffer.alloc(274).toString('base64')) === null);

// --- the job against a stand-in node: the fixtures as a program's whole history ---
const history = Object.values(real).sort((a, b) => b.blockTime - a.blockTime || (a.transaction.signatures[0] < b.transaction.signatures[0] ? 1 : -1));
const entries = history.map((tx) => ({ signature: tx.transaction.signatures[0], blockTime: tx.blockTime, err: null }));
let newestShown = 0; // how much of the newest end the node doesn't have yet
let refuse = null;
let served = {};
let onChain = [];
const node = createServer(async (req, res) => {
  let body = '';
  for await (const part of req) body += part;
  const { method, params } = JSON.parse(body);
  served[method] = (served[method] || 0) + 1;
  const answer = {
    getSignaturesForAddress: ([, { before, until, limit }]) => {
      const from = before ? entries.findIndex((e) => e.signature === before) + 1 : newestShown;
      const to = until ? entries.findIndex((e) => e.signature === until) : entries.length;
      return entries.slice(from, Math.min(from + limit, Math.max(from, to)));
    },
    getTransaction: ([signature]) => (signature === refuse ? null : history.find((tx) => tx.transaction.signatures[0] === signature)),
    getMultipleAccounts: ([mints]) => ({ value: mints.map(() => null) }),
    getProgramAccounts: () => onChain.map((data) => ({ account: { data: [data, 'base64'] } })),
  }[method](params);
  res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: answer }));
});
await new Promise((ready) => node.listen(0, '127.0.0.1', ready));

const work = mkdtempSync(join(tmpdir(), 'market-log-'));
const run = async (name, env = {}) => {
  const dir = join(work, name);
  mkdirSync(dir, { recursive: true });
  for (const file of ['market.mjs', 'marketTx.mjs', 'marketEvents.mjs', 'marketLog.mjs']) cpSync(join(root, file), join(dir, file));
  const { stdout } = await promisify(execFile)('node', ['market.mjs'], {
    cwd: dir,
    env: { PATH: process.env.PATH, HELIUS_RPC_URL: `http://127.0.0.1:${node.address().port}`, MARKET_RPS: '1000', ...env },
  });
  const read = (path) => JSON.parse(readFileSync(join(dir, path)));
  return { dir, stdout, read, state: () => read('kv/market_log_state.json') };
};
const stored = (job) => {
  const signatures = [];
  for (const month of job.read('data/market-log.json').months) signatures.push(...unpackRows(job.read(`kv/market_log/${month}.json`)).map((r) => `${r.kind} ${r.signature}`));
  return signatures;
};
const everything = history.slice().reverse().flatMap((tx) => readEvents(tx).events.map((e) => `${e.kind} ${tx.transaction.signatures[0]}`));

const first = await run('fresh');
check('a first run logs the whole history in order', same(stored(first), everything) && first.state().gaps.length === 0);
const published = first.read('data/market-log-recent.json');
check('published newest first', published.events[0][6] === entries[0].signature && published.events.length === everything.length && published.behind === 0);
check('a sale\'s seller and buyer by position', published.events.filter((e) => e[1] === 'sale').every((e) => published.wallets[e[3]] && published.wallets[e[5]]));
check('a price change carries an eighth item', published.events.every((e) => e.length === (e[1] === 'reprice' ? 8 : 7)));
served = {};
await run('fresh');
check('a second run asks for one page and nothing more', same(served, { getSignaturesForAddress: 1 }));

// The log starts beside sales already kept: the state as the job has it today.
const late = join(work, 'late');
mkdirSync(join(late, 'kv/market'), { recursive: true });
writeFileSync(join(late, 'kv/market_state.json'), JSON.stringify({ lastSig: entries[2].signature, readThrough: entries[2].blockTime * 1000, behind: 0 }));
let job = await run('late');
check('new transactions are logged at once', same(stored(job), everything.slice(-stored(job).length)) && stored(job).length >= 2);
check('the history before is a gap, left alone unasked', job.state().gaps.length === 1);
job = await run('late', { MARKET_BACKFILL: '4' });
check('a run reads only so many', job.state().gaps[0].left === entries.length - 2 - 4 && job.read('data/market-log.json').behind === entries.length - 6);
refuse = entries[8].signature;
job = await run('late', { MARKET_BACKFILL: '100' });
check('one not served yet is waited for', job.state().gaps[0].before === entries[7].signature);
refuse = null;
job = await run('late', { MARKET_BACKFILL: '100' });
check('the history fills in, in order and once', same(stored(job), everything) && job.state().gaps.length === 0 && job.read('data/market-log.json').behind === 0);

// The log starts at a fixed date: here between two transactions, mid-page.
const start = entries[7].blockTime * 1000; // the eighth newest is the oldest wanted
const wantedRows = history.filter((tx) => tx.blockTime * 1000 >= start).reverse().flatMap((tx) => readEvents(tx).events.map((e) => `${e.kind} ${tx.transaction.signatures[0]}`));
check('the start falls inside the history', entries[8].blockTime * 1000 < start && wantedRows.length < everything.length);
const dated = { MARKET_LOG_FROM: new Date(start).toISOString(), MARKET_BACKFILL: '100' };
mkdirSync(join(work, 'dated/kv'), { recursive: true });
const resume = JSON.stringify({ lastSig: entries[2].signature, readThrough: entries[2].blockTime * 1000, behind: 0 });
writeFileSync(join(work, 'dated/kv/market_state.json'), resume);
job = await run('dated', { ...dated, MARKET_BACKFILL: '2' });
check('only what is wanted counts as behind', job.read('data/listings.json').behind === 8 - 2 - 2 && job.read('data/listings.json').completeFrom === entries[3].blockTime * 1000);
served = {};
job = await run('dated', dated);
check('reading stops at the start, mid-page', same(stored(job), wantedRows) && served.getTransaction === 4);
check('and that is complete', job.state().gaps.length === 0 && job.read('data/market-log.json').behind === 0 && job.read('data/market-log.json').completeFrom === start);
served = {};
job = await run('dated', dated);
check('nothing older is read after', same(served, { getSignaturesForAddress: 1 }) && same(stored(job), wantedRows));
job = await run('dated-fresh', dated);
check('nor kept by a first run that reads it for the sales', same(stored(job), wantedRows) && same(job.read('data/market.json').sales, first.read('data/market.json').sales));
const now = await run('dated', { ...dated, MARKET_LOG_FROM: new Date(start + 1000).toISOString() });
check('nothing kept is dropped', same(stored(now), wantedRows));

// Listings from before the start come from the chain.
const account = (mint, seller, price, listedAt, changedAt) => {
  const d = Buffer.from(LISTING_ACCOUNT, 'base64');
  fromBase58(seller).copy(d, 10);
  fromBase58(mint).copy(d, 74);
  d.writeBigUInt64LE(BigInt(price * 1e6), 170);
  d.writeBigInt64LE(BigInt(listedAt / 1000), 211);
  d.writeBigInt64LE(BigInt(changedAt / 1000), 219);
  return d.toString('base64');
};
const [A, B, C] = [1, 2, 3].map((n) => toBase58(Buffer.alloc(32, n)));
const old = start - 86_400_000;
onChain = [account(A, C, 50, old, old), account(B, C, 60, old, old + 5000), account(C, C, 70, old, start + 5000)];
job = await run('dated', { ...dated, MARKET_RECONCILE_S: '0.001' });
const shown = Object.fromEntries(job.read('data/listings.json').listings.map((l) => [l[0], l]));
check('every listing on the chain is there, whatever its age', shown[A]?.[3] === 50 && shown[B]?.[3] === 60 && shown[C]?.[3] === 70 && shown[A][4] === old);
check('a first price is known only if it never changed', shown[A][5] === 50 && shown[B][5] === null && shown[C][5] === null);
check('they are no disagreement', job.state().check.differences.every((d) => ![A, B, C].includes(d[0])));
const [standing] = job.state().standing;
const changed = [row(start + 9000, 'reprice', 45, A, C), row(start + 9500, 'delist', null, A, C)];
openListings(changed, [standing]);
check('their later price changes and delistings have the old price', changed[0].old === 50 && changed[1].price === 45);

// The start moved back: the stretch that adds is read, and listings taken as standing
// at the old start are told by the log instead, without leaving the page meanwhile.
const early = { MARKET_LOG_FROM: new Date(old - 1000).toISOString() };
job = await run('dated', early);
const between = Object.fromEntries(job.read('data/listings.json').listings.map((l) => [l[0], l]));
check('an earlier start opens a gap', job.state().gaps.length === 1 && job.read('data/market-log.json').completeFrom === start && job.read('data/market-log.json').behind > 0);
check('nothing is assumed to stand since the old start', job.state().standing.length === 0);
check('the listings stay up meanwhile', [A, B, C].every((m) => same(between[m], shown[m])));
onChain = [account(B, C, 60, old, old + 5000)];
job = await run('dated', { MARKET_BACKFILL: '100', MARKET_RECONCILE_S: '0.001' });
check('the older stretch is read, in order and once', same(stored(job), everything) && job.state().gaps.length === 0);
check('no leftovers: what the chain has is what is shown', same(job.read('data/listings.json').listings.map((l) => l[0]), [B]));
served = {};
await run('dated');
check('and it is not opened again', same(served, { getSignaturesForAddress: 1 }));
onChain = [];
// The same while the first history is still being read.
mkdirSync(join(work, 'midway/kv'), { recursive: true });
writeFileSync(join(work, 'midway/kv/market_state.json'), resume);
await run('midway', { ...dated, MARKET_BACKFILL: '2' });
job = await run('midway', { MARKET_BACKFILL: '3' });
check('an unfinished history just goes on further', job.state().gaps.length === 1 && job.state().gaps[0].left === entries.length - 2 - 2 - 3);
job = await run('midway', { MARKET_BACKFILL: '100' });
check('to the very beginning', same(stored(job), everything) && job.state().gaps.length === 0);

// A run whose log was lost but whose sales were saved.
newestShown = 6;
await run('lost');
newestShown = 0;
const lost = join(work, 'lost');
writeFileSync(join(lost, 'kv/market_state.json'), JSON.stringify({ lastSig: entries[1].signature, readThrough: entries[1].blockTime * 1000, behind: 0 }));
job = await run('lost', { MARKET_BACKFILL: '100' });
check('a stretch that was missed is read later', same(stored(job), everything) && job.state().gaps.length === 0);

// The log broken: sales go on.
const broken = join(work, 'broken');
mkdirSync(join(broken, 'kv'), { recursive: true });
writeFileSync(join(broken, 'kv/market_log_state.json'), '{');
job = await run('broken');
check('a broken log does not stop the sales', same(job.read('data/market.json').sales, first.read('data/market.json').sales) && job.stdout.includes('not opened'));

node.close();
rmSync(work, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);

// Every action in one transaction of Beezie's marketplace program, for the log.
//
// The program writes an event for each thing it does (Anchor's `emit_cpi`: a call
// to itself carrying the event's bytes), so an action is read from what the
// program says it did rather than worked out from what moved. Instructions are
// checked against the events they should give: one that is new, or that gives no
// event, is returned in `unknown` and never dropped silently.

import { createHash } from 'node:crypto';
import { MARKET_PROGRAM } from './marketTx.mjs';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const EVENT_CALL = 'e445a52e51cb9a1d'; // Anchor's marker for an event sent as a call

export function fromBase58(text) {
  let n = 0n;
  for (const c of text) n = n * 58n + BigInt(ALPHABET.indexOf(c));
  const hex = n ? n.toString(16) : '';
  const body = Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
  return Buffer.concat([Buffer.alloc(/^1*/.exec(text)[0].length), body]);
}

export function toBase58(bytes) {
  let n = BigInt(`0x${bytes.toString('hex') || '0'}`);
  let text = '';
  for (; n; n /= 58n) text = ALPHABET[Number(n % 58n)] + text;
  for (const b of bytes) {
    if (b) break;
    text = `1${text}`;
  }
  return text;
}

const tagOf = (space, name) => createHash('sha256').update(`${space}:${name}`).digest('hex').slice(0, 16);
const key = (d, at) => toBase58(d.subarray(at, at + 32));
const dollars = (d, at) => Number(d.readBigUInt64LE(at)) / 1e6;

// After an 8-byte tag. Addresses first: the listing or offer account (0), then
// who, then the card; amounts are USDC with six decimals.
const EVENTS = {
  ListingCreated: { size: 176, currency: 128, read: (d) => ({ kind: 'list', actor: key(d, 32), mint: key(d, 64), price: dollars(d, 160) }) },
  ListingUpdated: { size: 112, read: (d) => ({ kind: 'reprice', actor: key(d, 32), mint: key(d, 64), price: dollars(d, 96) }) },
  ListingCancelled: {
    size: 128,
    // Taken down by someone else (Beezie's own authority can): kept as `other`.
    read: (d) => ({ kind: 'delist', actor: key(d, 32), mint: key(d, 64), price: null, other: key(d, 96) === key(d, 32) ? null : key(d, 96) }),
  },
  ListingFilled: { size: 184, currency: 128, read: (d) => ({ kind: 'sale', actor: key(d, 32), other: key(d, 64), mint: key(d, 96), price: dollars(d, 160) }) },
  BidCreated: { size: 184, currency: 128, read: (d) => ({ kind: 'offer', actor: key(d, 32), mint: key(d, 64), price: dollars(d, 168) }) },
  BidCancelled: { size: 104, read: (d) => ({ kind: 'offer-cancel', actor: key(d, 32), mint: key(d, 64), price: null }) },
  BidAccepted: { size: 192, currency: 128, read: (d) => ({ kind: 'offer-sale', other: key(d, 32), actor: key(d, 64), mint: key(d, 96), price: dollars(d, 168) }) },
};
const EVENT_BY_TAG = new Map(Object.entries(EVENTS).map(([name, spec]) => [tagOf('event', name), { name, ...spec }]));

// What each instruction must say it did.
const INSTRUCTIONS = {
  create_listing: 'ListingCreated',
  update_listing: 'ListingUpdated',
  cancel_listing: 'ListingCancelled',
  cancel_listing_by_authority: 'ListingCancelled',
  buy_listing: 'ListingFilled',
  create_bid: 'BidCreated',
  cancel_bid: 'BidCancelled',
  cancel_bid_by_authority: 'BidCancelled',
  close_expired_bid: 'BidCancelled',
  accept_bid: 'BidAccepted',
  // The program's own settings (set up July 22, changed since): nothing for the log.
  initialize: null,
  update_config: null,
};
const INSTRUCTION_BY_TAG = new Map(Object.entries(INSTRUCTIONS).map(([name, event]) => [tagOf('global', name), { name, event }]));

/** The names the program logs for its own instructions, in the order they ran. */
function loggedNames(logs) {
  const stack = [];
  const names = [];
  for (const line of logs || []) {
    const start = /^Program (\w+) invoke/.exec(line);
    if (start) stack.push(start[1]);
    else if (/^Program \w+ (success|failed)/.test(line)) stack.pop();
    else if (stack.at(-1) === MARKET_PROGRAM) {
      const name = /^Program log: Instruction: (\w+)/.exec(line);
      if (name) names.push(name[1]);
    }
  }
  return names;
}

/**
 * A `jsonParsed` getTransaction result as { events, unknown }.
 * An event: { at, kind, mint, actor, price, other }, in the order it happened.
 * `kind`: list, reprice, delist, sale, offer, offer-cancel (withdrawn by the
 * bidder), offer-expired (ran out and was closed), offer-sale (accepted).
 * The actor is the seller, or for an offer the bidder; `other` is the buyer.
 */
export function readEvents(tx) {
  const events = [];
  const unknown = [];
  if (!tx || tx.meta?.err) return { events, unknown };
  const names = loggedNames(tx.meta.logMessages);
  let ran = 0;

  tx.transaction.message.instructions.forEach((top, index) => {
    const inner = (tx.meta.innerInstructions || []).find((group) => group.index === index)?.instructions || [];
    let current = null; // the marketplace instruction being carried out
    let refund = null;
    const finish = () => {
      if (current && current.event && !current.said) unknown.push(`${current.name} gave no event`);
      current = null;
      refund = null;
    };
    for (const step of [top, ...inner]) {
      if (step.programId !== MARKET_PROGRAM) {
        const p = step.parsed;
        if (p?.type === 'transferChecked' && p.info.mint === USDC) refund = Number(p.info.tokenAmount.amount) / 1e6;
        continue;
      }
      const data = fromBase58(step.data);
      const tag = data.subarray(0, 8).toString('hex');
      if (tag !== EVENT_CALL) {
        finish();
        const logged = names[ran];
        ran += 1;
        current = { ...INSTRUCTION_BY_TAG.get(tag) };
        if (!current.name) {
          current = { name: logged || tag };
          unknown.push(current.name);
        }
        continue;
      }
      const eventTag = data.subarray(8, 16).toString('hex');
      const body = data.subarray(16);
      const spec = EVENT_BY_TAG.get(eventTag);
      if (!spec && current?.event === null) continue;
      if (!spec || body.length < spec.size) {
        unknown.push(`event ${spec?.name || eventTag}`);
        continue;
      }
      if (current?.event === spec.name) current.said = true;
      const event = { at: tx.blockTime * 1000, other: null, ...spec.read(body) };
      if (spec.currency && key(body, spec.currency) !== USDC) {
        unknown.push(`${spec.name} not in USDC`);
        event.price = null;
      }
      if (event.kind === 'offer-cancel') {
        event.price = refund;
        if (current?.name === 'close_expired_bid') event.kind = 'offer-expired';
      }
      events.push(event);
    }
    finish();
  });
  // Accepting an offer on a listed card also takes its listing down, in the same
  // instruction or one just before it: that is one action, the sale.
  const soldByOffer = new Set(events.filter((e) => e.kind === 'offer-sale').map((e) => `${e.mint}|${e.actor}`));
  return { events: events.filter((e) => e.kind !== 'delist' || !soldByOffer.has(`${e.mint}|${e.actor}`)), unknown };
}

export const LISTING_SIZE = 274;
const LISTING_TAG = tagOf('account', 'Listing');

/** An open listing from its account (base64), or null. Times in ms. */
export function readListing(base64) {
  const d = Buffer.from(base64 || '', 'base64');
  if (d.length !== LISTING_SIZE || d.subarray(0, 8).toString('hex') !== LISTING_TAG) return null;
  return {
    seller: key(d, 10),
    mint: key(d, 74),
    price: dollars(d, 170),
    listedAt: Number(d.readBigInt64LE(211)) * 1000,
    changedAt: Number(d.readBigInt64LE(219)) * 1000,
  };
}

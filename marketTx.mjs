// Reading one transaction of Beezie's marketplace program for the sales in it.
//
// A sale is a program instruction that both moves a card (a Metaplex Core
// transfer) and moves USDC: an offer accepted, or a listing bought. Listings,
// offers, cancellations and refunds each do only one of the two, so they are not
// sales. The USDC that moves is the price, split between the seller and the fees.

export const MARKET_PROGRAM = 'BZMQcxt629ovyruNepSGAYCQLLb27CnVsACyQbXXX9pu';
const CORE = 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const keyOf = (k) => (typeof k === 'string' ? k : k?.pubkey);

/**
 * The sales in a `jsonParsed` getTransaction result, as
 * { ix, at, mint, seller, buyer, price, kind }: `price` in dollars, `kind`
 * 'offer' (an offer accepted) or 'buy' (a listing bought).
 */
export function readSales(tx) {
  if (!tx || tx.meta?.err) return [];
  const keys = tx.transaction.message.accountKeys.map(keyOf);
  const owners = new Map(
    [...(tx.meta.preTokenBalances || []), ...(tx.meta.postTokenBalances || [])].map((b) => [keys[b.accountIndex], b.owner])
  );
  const logs = tx.meta.logMessages || [];
  const accepted = logs.some((l) => l.endsWith('Instruction: AcceptBid')) && !logs.some((l) => l.endsWith('Instruction: BuyListing'));

  const sales = [];
  tx.transaction.message.instructions.forEach((instruction, ix) => {
    if (instruction.programId !== MARKET_PROGRAM) return;
    const inner = (tx.meta.innerInstructions || []).find((group) => group.index === ix)?.instructions || [];
    // Core's transfer accounts: asset, collection, payer, authority, new owner, …
    const moved = inner.find((i) => i.programId === CORE && i.accounts?.length >= 5);
    const paid = inner
      .map((i) => i.parsed)
      .filter((p) => p?.type === 'transferChecked' && p.info.mint === USDC)
      .map((p) => ({ to: p.info.destination, amount: Number(p.info.tokenAmount.amount) }));
    if (!moved || !paid.length) return;

    const total = paid.reduce((sum, p) => sum + p.amount, 0);
    // The seller's share is by far the largest; the rest are fees.
    const seller = owners.get(paid.reduce((a, b) => (b.amount > a.amount ? b : a)).to);
    if (!seller || !(total > 0)) return;
    sales.push({
      ix,
      at: tx.blockTime * 1000,
      mint: moved.accounts[0],
      seller,
      buyer: moved.accounts[4],
      price: total / 1e6,
      kind: accepted ? 'offer' : 'buy',
    });
  });
  return sales;
}

/** A card's name from its Metaplex Core account data (base64), or null. */
export function readCardName(base64) {
  const data = Buffer.from(base64 || '', 'base64');
  // key (1 = asset), owner (32), update authority (tag, then 32 unless none), name.
  if (data.length < 40 || data[0] !== 1) return null;
  let at = 33;
  const tag = data[at];
  at += 1 + (tag ? 32 : 0);
  const length = data.readUInt32LE(at);
  at += 4;
  return length > 0 && length <= 400 && at + length <= data.length ? data.subarray(at, at + length).toString('utf8') : null;
}

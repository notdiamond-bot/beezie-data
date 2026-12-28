# beezie-data

The numbers behind Grail Hunter's Data tab, counted by a GitHub Actions job every
five minutes. Public numbers only; nothing is signed in.

(The five-minute samples of each claw's figures that fed the old Graphs tab were
switched off in Nov 2026; they remain in this repository's history.)

## The Data tab's numbers

`build-stats.mjs` (run by the workflow every five minutes) counts every pull on
Beezie's Solana claws using the site's own counting code in `api/`, against files in
`kv/` instead of a database. It only adds pulls it hasn't counted, so finished days
are saved once and kept. It then writes the periods the Data tab shows to `data/`, published each run as a single replaced commit on the `snapshots` branch (so no history builds up):
`summary-1.json` (today, UTC), `-7`, `-30`, `-91`, `-182`, `-365` (calendar days, today
so far included) and `summary-24h.json` (the last 24 hours as they ran, with hourly buckets).

A player has 15 minutes to keep a slab or swap it, and Beezie lists it as kept until they
swap. So a pull is only saved to `kv/` once it is 20 minutes old; newer ones are added to
the summaries as the feed has them now and counted afresh next run. `recount.mjs` ran once
to rebuild the days from Nov 12 2026, which had been saved too early.

Base's history from before Beezie's migration is not here: Beezie's feed no longer lists
it, so it can only be imported from the site's old store.

## The Market tab's sales

`market.mjs` reads every buy and sale on Beezie's marketplace from Solana (the
marketplace program's transactions; `marketTx.mjs` picks out the sales: listings
bought and offers accepted). Sales are kept in `kv/market/<month>.json` and published as
`data/market.json` (all) and `data/market-recent.json` (the newest) on `snapshots`.
Nothing is asked of Beezie: card names are on chain, and player names come from the
pulls already counted. A first run reads the whole history, 600 transactions a run
(about 12,500 Helius credits once; a few hundred a day after).

## The marketplace log and the open listings

The reads made for the sales also feed a log of everything done on the marketplace
(`marketEvents.mjs` reads a transaction, `marketLog.mjs` keeps the log): `list`,
`reprice`, `delist`, `sale` (a listing bought), `offer`, `offer-cancel` (withdrawn),
`offer-expired` (ran out and was closed) and `offer-sale` (accepted). They come from the
events the program itself writes. An instruction or event the reader doesn't know is
counted under `unknown` in `kv/market_log_state.json` and printed, never dropped quietly.

The log holds everything since the program began in July 2026 (`MARKET_LOG_FROM`, a date
before its first transaction; a later one leaves the older part out). It is kept in
`kv/market_log/<month>.json`. Stretches not read yet are `gaps` in the
state, filled newest first, `MARKET_BACKFILL` transactions a run (the whole history is about
18,700 credits once, over about 75 runs); a run whose save was lost
leaves a gap too, so it is read again. What is for sale follows from the log and is checked
against the program's own listings every `MARKET_RECONCILE_S` seconds: the chain wins, and
the differences are in the state's `check` and in the job's output. That is also how
every open listing is there from the first check, before the history is read.

Published to `data/` (cards and wallets by position; every file has `behind`, the
transactions still to read, and `completeFrom`, the time the log has everything since, its start once caught up):

- `listings.json`: `[mint, name, seller, price, listedAt, firstPrice, changedAt]`, newest
  first. `firstPrice` is null for a repriced one the log doesn't reach back to yet: not known.
- `market-log.json` (30 days), `market-log-recent.json` (newest 300) and
  `market-log-<month>.json` (each month; `months` in the first lists them):
  `[at, kind, card, actor, price, other, signature]`, newest first, and for a `reprice` the
  old price. The actor is the seller, or an offer's bidder; `other` is the buyer, or for a
  `delist` whoever took it down if not the seller. A `delist` has the price it was asking.

Tests: `node test/market-log.test.mjs`.

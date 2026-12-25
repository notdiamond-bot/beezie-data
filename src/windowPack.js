// The Claw Log's 24-hour window as tables: each slab and each player is written once
// and every pull is a row of numbers pointing at them. About a third of the download
// of the plain file, with nothing left out. Shared, word for word, with the
// beezie-data job, which packs it (pack-window.mjs); the site unpacks it.

const VERSION = 1;
const own = (row, field) => Object.prototype.hasOwnProperty.call(row, field);
const pick = (row, fields) => Object.fromEntries(fields.filter((f) => own(row, f)).map((f) => [f, row[f]]));

const SLAB = ['tokenId', 'name', 'image'];
const PLAYER = ['wallet', 'player'];

// A list of distinct entries, and each one's place in it.
function table() {
  const entries = [];
  const places = new Map();
  return {
    entries,
    place(entry) {
      const key = JSON.stringify(entry);
      if (!places.has(key)) places.set(key, entries.push(entry) - 1);
      return places.get(key);
    },
  };
}

export function packWindow({ pulls, ...rest }) {
  const keys = table();
  const slabs = table();
  const players = table();
  const statuses = table();
  const cols = { key: [], slab: [], player: [], status: [], ago: [], swap: [], item: [] };
  let before = rest.updatedAt;
  for (const pull of pulls) {
    cols.key.push(keys.place(pull.key));
    cols.slab.push(slabs.place(pick(pull, SLAB)));
    cols.player.push(players.place(pick(pull, PLAYER)));
    cols.status.push(statuses.place(pick(pull, ['status'])));
    cols.ago.push(before - pull.at); // since the pull above it: small numbers
    cols.swap.push(pull.swapValue ?? null);
    cols.item.push(pull.itemValue ?? null);
    before = pull.at;
  }
  return { ...rest, packed: VERSION, keys: keys.entries, slabs: slabs.entries, players: players.entries, statuses: statuses.entries, cols };
}

/** The window as it was before packing, or null if this isn't one this page can read. */
export function unpackWindow(file) {
  if (file?.packed !== VERSION || !Array.isArray(file.cols?.key)) return null;
  const { packed: _, keys, slabs, players, statuses, cols, ...rest } = file;
  let at = file.updatedAt;
  const pulls = cols.key.map((key, i) => {
    at -= cols.ago[i];
    return {
      key: keys[key],
      ...slabs[cols.slab[i]],
      at,
      ...players[cols.player[i]],
      ...statuses[cols.status[i]],
      swapValue: cols.swap[i],
      itemValue: cols.item[i],
    };
  });
  return { ...rest, pulls };
}

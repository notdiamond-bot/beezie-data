"""The username log before Dec 25 2026, worked out once from this repo's own history.

Every run saves the day files with the names Beezie gave at that moment. A name is
taken as seen when the wallet had new pulls in that save, not when an old one was
carried over. Run in a full clone, with the file of full wallet addresses to names:
    python3 rebuild-renames.py <git dir> kv/beezie_player_names.json kv/beezie_player_renames.json
"""
import collections, json, subprocess, sys

git, names_file, log_file = sys.argv[1:4]
MIN, BULK = 60_000, 1000
LOG_BEGAN = 1798197658446  # the first log's own time; later entries were seen live
PLATFORMS = {'72e4YKH5WWpGu9rzxn6LcjctifKWhNosXGjYETDZuuX7', '219LEfnqZWRRh84wxsFYWwif4bWA9d8oCjkfMxXghEeH'}

G = ['git', '-C', git]
raw = subprocess.run(G + ['log', '--reverse', '--raw', '--no-abbrev', '--format=C %ct', 'HEAD', '--'] +
                     [f'kv/beezie_stats_{v}_2*' for v in ('v2', 'v3', 'v4')], capture_output=True, text=True, check=True).stdout
saves, at = [], None
for line in raw.splitlines():
    if line.startswith('C '): at = int(line[2:]) * 1000
    elif line.startswith(':'):
        meta, path = line.split('\t', 1)
        if meta.split()[4][0] != 'D': saves.append((at, meta.split()[3], path))
cat = subprocess.Popen(G + ['cat-file', '--batch'], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
def blob(sha):
    cat.stdin.write((sha + '\n').encode()); cat.stdin.flush()
    size = int(cat.stdout.readline().split()[2]); body = cat.stdout.read(size); cat.stdout.read(1)
    return json.loads(body)

held, seen, per_save = {}, collections.defaultdict(list), collections.Counter()
for at, sha, path in saves:
    now, was = blob(sha), held.get(path, {})
    for wid, name in now['names'].items():
        if now['players'].get(wid) != was.get('players', {}).get(wid) or was.get('names', {}).get(wid) != name:
            seen[wid].append((at, path[-15:-5], name)); per_save[at] += 1
    held[path] = now

# Recounts of everything. One of them carried older names over to old days, so its
# names aren't from that moment: it is left out.
bulk = {at for at, n in per_save.items() if n > BULK}
mixed = {at for at in bulk if any(len({n for t, _, n in v if t == at}) > 1 for v in seen.values())}

current = json.load(open(names_file))['names']
owners = collections.defaultdict(list)
for wallet in current: owners[wallet[:10]].append(wallet)
live = [e for e in json.load(open(log_file)) if e['at'] > LOG_BEGAN]
first_live = {}
for e in sorted(live, key=lambda e: e['at']): first_live.setdefault(e['wallet'], e['from'])

log = []
for wid, found in seen.items():
    if len(owners[wid]) != 1 or owners[wid][0] in PLATFORMS: continue
    wallet, last = owners[wid][0], None
    found = [f for f in sorted(found) if f[0] not in mixed and f[0] < LOG_BEGAN]
    for at, _, name in found + [(LOG_BEGAN, '', first_live.get(wallet, current[wallet]))]:
        if last and last[1] != name:
            # The feed is read a little before it is saved; long before, in a recount.
            log.append({'wallet': wallet, 'from': last[1], 'to': name, 'at': at,
                        'after': last[0] - (60 if last[0] in bulk else 10) * MIN})
        last = (at, name)
log = sorted(log + live, key=lambda e: e['at'])
json.dump(log, open(log_file, 'w'), ensure_ascii=False, separators=(',', ':'))
print(len(log), 'changes;', len(live), 'seen live')

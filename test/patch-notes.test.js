const test = require('node:test');
const assert = require('node:assert');
const { cleanLine, linesFor, collect, makePost, addPosts, lastRun } = require('../scripts/patch-notes');

const code = [{ filename: 'public/js/traffic.js', additions: 300, deletions: 2 }];
const stamp = [{ filename: 'public/index.html', additions: 1, deletions: 1 }, { filename: 'public/version.json', additions: 1, deletions: 1 }];

test('commit subjects are tidied for players', () => {
  assert.equal(cleanLine('fix(bots): stop jitter at doors (#12)'), 'Stop jitter at doors');
  assert.equal(cleanLine('Build 1798079500: Calder Basin roads join up'), 'Calder Basin roads join up');
  assert.equal(cleanLine('Maps load faster (mapcache.js, WHG.cache)'), 'Maps load faster');
  assert.equal(cleanLine('Locks: AIM-120 9 km -> 4 km.'), 'Locks: AIM-120 9 km to 4 km');
  assert.equal(cleanLine('Discord shows it in the WildHavenGames launcher'), 'Discord shows it in the WildHavenGames\u2122 launcher');
  assert.equal(cleanLine('WildHavenGames Studio presents'), 'WildHavenGames Studio\u2122 presents');
});

test('which commits make lines', () => {
  assert.deepEqual(linesFor({ message: 'Campaign: city traffic\n\nbody', files: code }, ['public']), ['Campaign: city traffic']);
  assert.deepEqual(linesFor({ message: 'Build 1798080006: city traffic', files: stamp }, ['public']), []);
  assert.deepEqual(linesFor({ message: 'Build 1798079500: roads join up', files: [...stamp, ...code] }, ['public']), ['Roads join up']);
  assert.deepEqual(linesFor({ message: 'Tidy the test runner', files: [{ filename: 'test/x.js' }] }, ['public']), []);
  assert.deepEqual(linesFor({ message: 'chore: bump deps', files: code }, ['public']), []);
  assert.deepEqual(linesFor({ message: 'Merge branch x', files: code }, ['public']), []);
  assert.deepEqual(linesFor({ message: 'Rework nav grid internals\n\nPlayers: Bots walk round walls instead of into them\nPlayers: Doors work again', files: code }, ['public']),
    ['Bots walk round walls instead of into them', 'Doors work again']);
  assert.deepEqual(linesFor({ message: 'Refactor\n\nPlayers: none', files: code }, ['public']), []);
});

test('repeats and country words are left out; newest first', () => {
  const { lines, shas } = collect([
    { sha: 'a', message: 'Campaign: city traffic on Harrow Reach', files: code },
    { sha: 'b', message: 'Chest tape reads OPERA (was CANADA)', files: code },
    { sha: 'c', message: 'Build 2: city traffic on Harrow Reach', files: [...stamp, ...code] },
    { sha: 'd', message: 'Bots find another way', files: code },
  ], ['public']);
  assert.deepEqual(lines, ['Bots find another way', 'Campaign: city traffic on Harrow Reach']);
  assert.deepEqual(shas, ['a', 'b', 'c', 'd']);
});

test('a post, and news.json keeps a limited number of them', () => {
  const p = makePost({ id: 'cc' }, ['One', 'Two', 'Three'], ['a'], 123, new Date('2026-12-24T03:07:00Z'));
  assert.equal(p.tag, 'patch'); assert.equal(p.build, '123'); assert.equal(p.time, '2026-12-24T03:07:00Z');
  assert.equal(p.title, 'One, and 2 more changes');
  assert.equal(p.body, '• One\n\n• Two\n\n• Three');
  let news = { v: 1, items: [{ id: 'hello', tag: 'studio', title: 'Hi' }] };
  for (let i = 0; i < 70; i++) news = addPosts(news, [{ ...p, id: 'p' + i, time: new Date(Date.UTC(2026, 11, 24, 0, i)).toISOString() }]);
  assert.equal(news.items.filter(n => n.tag === 'patch').length, 60);
  assert.equal(news.items[0].id, 'p69');
  assert.ok(news.items.some(n => n.id === 'hello'));
  const r = lastRun(news, 'cc');
  assert.ok(r.said.has('two'));
  assert.equal(r.last, Date.UTC(2026, 11, 24, 1, 9));
  assert.ok(r.seen.has('a'));
});

test('the next run never reaches back before the last post started, and skips lines already posted', () => {
  const p = makePost({ id: 'cc' }, ['City traffic'], ['a'], 1, new Date('2026-12-24T02:51:50Z'), Date.parse('2026-12-24T01:51:50Z'));
  const r = lastRun({ items: [p] }, 'cc');
  assert.equal(r.last, Date.parse('2026-12-24T02:51:50Z'));
  assert.equal(r.floor, Date.parse('2026-12-24T01:51:50Z'));
  const { lines } = collect([{ sha: 'z', message: 'Build 9: city traffic', files: code }, { sha: 'y', message: 'New thing', files: code }], ['public'], r.said);
  assert.deepEqual(lines, ['New thing']);
});

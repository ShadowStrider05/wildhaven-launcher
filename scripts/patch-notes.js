#!/usr/bin/env node
// Hourly patch notes. Run by .github/workflows/patch-notes.yml once an hour.
//
// For every game in assets/catalog.json that installs from a GitHub repository, it reads the commits
// pushed to that repository's branch since the last patch notes, turns them into short lines for
// players and adds one "Patch notes" post to assets/news.json. An hour with no player-facing changes
// adds nothing. It needs no paid service: the lines come from the commit messages.
//
// How a commit becomes a line (see "Patch notes" in README.md):
//   - a commit body with "Players:" lines uses those lines, one bullet each ("Players: none" skips it)
//   - otherwise the commit's first line, tidied: prefixes like "fix:" or "Build 123:" and file names go
//   - commits that only touch files outside the game's folder, only stamp a build number, or start
//     with merge/chore/docs/test/ci/wip/refactor/style/bump/revert are left out
//
//   node scripts/patch-notes.js            writes assets/news.json if there's something new
//   node scripts/patch-notes.js --dry-run  prints what it would post
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const NEWS = path.join(ROOT, 'assets', 'news.json');
const CATALOG = path.join(ROOT, 'assets', 'catalog.json');
const KEEP_PATCH_POSTS = 60;   // older patch notes drop off news.json
const MAX_LINES = 12;          // bullets in one post
const LOOK_BACK_H = 6;         // re-read this far before the last post, for commits pushed late
const FIRST_RUN_H = 1;         // with no patch notes yet, start from the last hour
const MAX_WINDOW_H = 48;

// words that stay out of the launcher's text (William, Dec 23: sides will be customisable, so no
// country-vs-country wording). A line with one of them is left out.
const SKIP_WORDS = [/\bUSA?\b/, /\bU\.S\./, /\bCanad(a|ian)s?\b/i, /\bCAD\b/, /\bCADPAT\b/i];

const SKIP_SUBJECT = /^(merge|revert|chore|docs?|tests?|ci|wip|refactor|style|bump|lint|format)\b/i;

// ---- turning one commit into lines for players
function cleanLine(text) {
  let s = String(text || '').trim();
  s = s.replace(/^\[[^\]]*\]\s*/, '');                                   // [tag] subject
  s = s.replace(/^(feat|fix|perf|build|ux|ui|game|campaign-wip)(\([^)]*\))?!?:\s*/i, ''); // conventional prefixes
  s = s.replace(/^build\s+\d+\s*[:\-–]\s*/i, '');                         // Build 1798080006: ...
  s = s.replace(/\s*\((?:#\d+|[0-9a-f]{7,40})\)\s*$/i, '');                // (#12) or (abc1234)
  s = s.replace(/\s*\([^)]*\b[\w./-]+\.(?:js|mjs|json|html|css|glb|gltf|wasm|md)\b[^)]*\)/gi, ''); // (file.js, ...)
  s = s.replace(/\s+[\w./-]+\/[\w./-]+\.(?:js|mjs|json|html|css)\b/gi, ''); // public/js/x.js
  s = s.replace(/\s+[\w-]+\.(?:js|mjs|json|css)\b/gi, '');                 // x.js
  s = s.replace(/\s*->\s*/g, ' to ').replace(/\s{2,}/g, ' ').replace(/[\s;,.:-]+$/, '').trim();
  if (!s) return '';
  s = s[0].toUpperCase() + s.slice(1);
  // the studio's names always carry the trademark sign (William, Jan 2 2027); not in web or email addresses
  s = s.replace(/WildHavenGames Studio(?!\u2122)/g, 'WildHavenGames Studio\u2122').replace(/WildHavenGames(?!\u2122| Studio|[-.@/]\w)/g, 'WildHavenGames\u2122');
  return s.length > 200 ? s.slice(0, 197).replace(/\s+\S*$/, '') + '…' : s;
}
const norm = s => s.toLowerCase().replace(/^(campaign|operations|frontline)\s*:\s*/, '').replace(/[^a-z0-9]+/g, ' ').trim();

function isStampOnly(files, dir) {
  if (!files || !files.length) return false;
  const stamp = new Set([`${dir}/version.json`, `${dir}/index.html`].map(f => f.replace(/^\/+/, '')));
  return files.every(f => stamp.has(f.filename) && (f.additions || 0) <= 2 && (f.deletions || 0) <= 2);
}
function touchesGame(files, dirs) {
  if (!files) return true; // no file list: don't guess it away
  return files.some(f => dirs.some(d => !d || f.filename === d || f.filename.startsWith(d + '/')));
}

// commit: { sha, message, files: [{ filename, additions, deletions }] } -> lines for players
function linesFor(commit, dirs) {
  const [subject, ...rest] = String(commit.message || '').split('\n');
  const body = rest.join('\n');
  const said = [...body.matchAll(/^\s*players?\s*:\s*(.+)$/gim)].map(m => m[1].trim());
  if (said.length) {
    if (said.some(l => /^(none|-|nothing|n\/a)\.?$/i.test(l))) return [];
    return said.map(cleanLine).filter(Boolean);
  }
  if (/^merge\b/i.test(subject) || SKIP_SUBJECT.test(subject.trim())) return [];
  if (!touchesGame(commit.files, dirs)) return [];
  if (isStampOnly(commit.files, dirs[0])) return [];
  const l = cleanLine(subject);
  return l ? [l] : [];
}

// commits oldest first -> { lines, shas } with repeats (a feature commit and its build stamp) removed
function collect(commits, dirs, said = new Set()) {
  const lines = [], seen = new Set(said), shas = [];
  for (const c of commits) {
    shas.push(c.sha);
    for (const l of linesFor(c, dirs)) {
      if (SKIP_WORDS.some(w => w.test(l))) continue;
      const k = norm(l);
      if (!k || seen.has(k)) continue;
      seen.add(k); lines.push(l);
    }
  }
  return { lines: lines.reverse(), shas }; // newest change first
}

function makePost(game, lines, shas, build, now, from = null) {
  const shown = lines.slice(0, MAX_LINES);
  const more = lines.length - shown.length;
  let title = shown[0];
  if (lines.length > 1) title += `, and ${lines.length - 1} more change${lines.length > 2 ? 's' : ''}`;
  if (title.length > 140) title = shown[0].slice(0, 120).replace(/\s+\S*$/, '') + `… and ${lines.length - 1} more`;
  const body = shown.map(l => '• ' + l).concat(more > 0 ? [`• And ${more} smaller change${more > 1 ? 's' : ''}`] : []).join('\n\n');
  const iso = now.toISOString();
  return {
    id: `${game.id}-patch-${iso.slice(0, 16).replace(/\D/g, '')}`,
    game: game.id,
    tag: 'patch',
    date: iso.slice(0, 10),
    time: iso.replace(/\.\d+Z$/, 'Z'),
    build: build == null ? undefined : String(build),
    from: from == null ? undefined : new Date(from).toISOString().replace(/\.\d+Z$/, 'Z'),
    title,
    body,
    commits: shas,
  };
}

// news.json with the new posts on top; older patch notes past KEEP_PATCH_POSTS (per game) drop off
function addPosts(news, posts) {
  const items = [...posts, ...(news.items || [])];
  const count = {};
  return { ...news, v: news.v || 1, items: items.filter(n => n.tag !== 'patch' || (count[n.game] = (count[n.game] || 0) + 1) <= KEEP_PATCH_POSTS) };
}

// where the last patch notes for a game stopped
// (a post covers commits from its "from" time up to its own time; the next run never looks before that "from")
function lastRun(news, gameId) {
  const mine = (news.items || []).filter(n => n.tag === 'patch' && n.game === gameId);
  const recent = mine.slice(0, 30);
  const seen = new Set(recent.flatMap(n => n.commits || []));
  const said = new Set(recent.flatMap(n => String(n.body || '').split(/\n+/).map(l => norm(l.replace(/^\s*•\s*/, ''))).filter(Boolean)));
  const newest = mine.reduce((a, n) => (!a || Date.parse(n.time) > Date.parse(a.time) ? n : a), null);
  const last = newest && Number.isFinite(Date.parse(newest.time)) ? Date.parse(newest.time) : null;
  const floor = newest && Number.isFinite(Date.parse(newest.from)) ? Date.parse(newest.from) : null;
  return { last, floor, seen, said };
}

// ---- GitHub
async function gh(url) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'wildhaven-patch-notes' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = 'Bearer ' + process.env.GITHUB_TOKEN;
  const r = await fetch(url.startsWith('http') ? url : 'https://api.github.com/' + url, { headers });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

async function notesForGame(game, news, now) {
  const { github: repo, branch = 'main', path: dir = '' } = game.source;
  const dirs = [dir.replace(/^\/+|\/+$/g, ''), ...(game.patchNotesPaths || [])];
  const { last, floor, seen, said } = lastRun(news, game.id);
  const from = Math.max(last != null ? Math.max(last - LOOK_BACK_H * 3600e3, floor ?? -Infinity) : now - FIRST_RUN_H * 3600e3,
    now - MAX_WINDOW_H * 3600e3);
  const list = [];
  for (let page = 1; page <= 5; page++) {
    const got = await gh(`repos/${repo}/commits?sha=${encodeURIComponent(branch)}&since=${new Date(from).toISOString()}&per_page=100&page=${page}`);
    list.push(...got);
    if (got.length < 100) break;
  }
  const fresh = list.filter(c => !seen.has(c.sha)).reverse(); // oldest first
  if (!fresh.length) return null;
  const commits = [];
  for (const c of fresh) {
    const full = await gh(`repos/${repo}/commits/${c.sha}`);
    commits.push({ sha: c.sha, message: c.commit.message, files: full.files });
  }
  const { lines, shas } = collect(commits, dirs, said);
  const head = list[0].sha;
  let build = null;
  try {
    const v = await gh(`https://raw.githubusercontent.com/${repo}/${head}/${dir ? dir + '/' : ''}${game.versionFile || 'version.json'}`);
    build = v[game.versionKey || 'b'] ?? null;
  } catch {}
  if (!lines.length) return { post: null, shas };
  return { post: makePost(game, lines, shas, build, new Date(now), from), shas };
}

async function main() {
  const dry = process.argv.includes('--dry-run');
  const now = Date.now();
  const catalog = JSON.parse(fs.readFileSync(CATALOG, 'utf8'));
  let news = JSON.parse(fs.readFileSync(NEWS, 'utf8'));
  const posts = [], summary = [];
  for (const game of catalog.games || []) {
    if (!game.source || !game.source.github || game.patchNotes === false) continue;
    const r = await notesForGame(game, news, now);
    if (r && r.post) { posts.push(r.post); summary.push(`${game.name}: ${r.post.title}`); }
    else summary.push(`${game.name}: nothing new for players`);
  }
  console.log(summary.join('\n'));
  if (dry) { for (const p of posts) console.log('\n' + JSON.stringify(p, null, 2)); return; }
  if (!posts.length) return;
  news = addPosts(news, posts);
  fs.writeFileSync(NEWS, JSON.stringify(news, null, 2) + '\n');
  // the workflow uses this as the commit message
  fs.writeFileSync(path.join(ROOT, '.patch-notes-msg'), 'Patch notes: ' + posts.map(p => `${p.game} build ${p.build || '?'}`).join(', ') + '\n');
}

if (require.main === module) main().catch(e => { console.error(e.message || e); process.exit(1); });
module.exports = { main, cleanLine, linesFor, collect, makePost, addPosts, lastRun, isStampOnly };

# WildHavenGames launcher

The desktop launcher for WildHavenGames Studio games: a game library, news, sign-in and updates.
Built with Electron in plain JavaScript. Copper Crater is the first game; more are added by editing a catalog file, not the code.

## What's here

```
launcher/
  src/main.js          main process: windows, games, sign-in, updates
  src/preload.js       the launcher page's only way to talk to the main process
  src/game-preload.js  hands a game a few read-only values before it starts (window.WHG, catalog globals)
  src/catalog.js       checks the game catalog and news (bad entries are dropped)
  src/discord.js       Discord status ("Playing Copper Crater") through the Discord app on the player's PC
  src/installer.js     downloads, checks (SHA-256), unpacks and updates "package" games
  src/api.js           talks to the WildHaven API (sign-in, news, catalog)
  src/config.json      apiBase: the API address ("" = not set up yet; guests can still play)
  renderer/            the launcher's screens (Library, game page, News, Updates, Settings, sign-in)
  assets/catalog.json  the games the launcher ships with
  assets/news.json     the news it ships with (used until the API is set up)
  build/               icon and the packaging hook
  scripts/patch-notes.js  writes the hourly patch notes (run by .github/workflows/patch-notes.yml)
  api/                 the WildHaven API server (Cloudflare Worker + D1), not deployed yet
  test/                node tests for the catalog, installer, accounts server and patch notes
```

## For players

One file: **WildHavenGames-Setup.exe**. Open it, install, and the launcher does the rest: Install, Update and Play for
every game, like Steam. Games and the launcher update themselves.

Once the launcher's GitHub repository is public, the newest installer is always at
`https://github.com/ShadowStrider05/wildhaven-launcher/releases/latest/download/WildHavenGames-Setup.exe`.

## Releasing things (no manual builds)

| You want to | You do | What happens |
|---|---|---|
| Update Copper Crater | Push to `main` of `copper-crater` with a new build number, as now | Installed launchers download the new build in the background. A game that is open switches at its next break, like the website. |
| Add a game to the launcher | Add an entry to `assets/catalog.json` in the launcher repo and push | Every launcher shows it with an Install button within minutes (no launcher update needed) |
| Post patch notes | Nothing: push game changes as usual | Once an hour a post lists the hour's changes in every launcher's News and Updates screens (see "Patch notes") |
| Post news | Add an item to `assets/news.json` in the launcher repo and push | Shows in every launcher's News screen within minutes, with no launcher release |
| Update the launcher itself | Push to `main` of the launcher repo | GitHub builds the Setup .exe on Windows, publishes it as a release, and installed launchers update themselves |

The launcher build runs in `.github/workflows/release.yml` (GitHub Actions, free for public repositories).
Press **Run workflow** on the Actions tab to build without a code change.

## Patch notes

`.github/workflows/patch-notes.yml` runs at 7 minutes past every hour (GitHub's clock can run it a few minutes late).
For each game in `assets/catalog.json` with a `source.github` repository, `scripts/patch-notes.js` reads the commits
pushed to that branch since the last patch notes and adds one post to `assets/news.json`:

- tag `patch`, shown as **Patch notes** with the game, the build number (from `version.json` on the branch) and the time
- a title (the newest change, "and N more changes") and one bullet per change, newest first, 12 at most
- nothing is posted for an hour with no changes for players; the newest 60 patch posts per game are kept

Launchers fetch news from this repository every 5 minutes while open, redraw News and Updates when a post arrives,
and put a dot on News until the player opens it. News pushes never make a launcher release.
The job is free on a public repository and needs no keys. Set `"patchNotes": false` on a game in the catalog to turn
it off for that game; `"patchNotesPaths": ["lobby"]` counts changes in more folders than the game's `source.path`.

How a commit becomes a line:

| Commit | Line |
|---|---|
| Body has `Players: <line>` lines | Each one becomes a bullet, word for word (tidied). The subject is not used. |
| Body has `Players: none` | Left out |
| Otherwise | The first line, tidied: `fix:`/`feat(x):`/`Build 123:` prefixes, `(#12)`, file names and `->` go |
| Subject starts with merge, revert, chore, docs, test, ci, wip, refactor, style, bump, lint, format | Left out |
| Touches no file in the game's folder, or only stamps the build number (`index.html`/`version.json`) | Left out |
| Same line as another this hour (a change and its build stamp) | Shown once |
| Names a country (US, USA, Canada, Canadian, CAD, CADPAT) | Left out, since players will pick their own sides |

**Convention for commit messages:** write the first line as a player would read it ("Bots find another way when
they're blocked"), not a code note. When the first line is technical, or one commit holds several changes players
should hear about, add one `Players:` line per change at the end of the body:

```
Rework nav grid cell snapping and area labels

Players: Bots walk round walls instead of into them
Players: Raised house floors count as floors, so bots use the doors
```

Use `Players: none` for changes players won't notice. Try it locally with `node scripts/patch-notes.js --dry-run`
(set `GITHUB_TOKEN` for a higher GitHub rate limit).

## Discord status

Games run inside the launcher, so Discord's own game detection only sees WildHavenGames. The launcher tells
Discord which game is open instead (Discord Rich Presence, through the Discord app on the player's PC):

- **Playing Copper Crater** with the game's picture and a timer, from the moment the game opens until it closes
- the mode and map underneath, when the game reports them with `WHG.setActivity` (Copper Crater does)
- players can turn it off in Settings ("Show what you're playing on Discord"); with Discord closed nothing happens

Each game needs its own Discord application, made at discord.com/developers/applications (New Application).
The application's **name** is what Discord shows after "Playing". Put its **Application ID** in the game's catalog
entry; no launcher release is needed, launchers pick it up with the catalog:

```json
"discord": { "appId": "1585861728569135298", "largeText": "Copper Crater" }
```

For a native game (a Windows .exe such as No Jurisdiction) the status is tied to the game's own program, and it
can't report a mode or map, so `"details"` and `"state"` in the same `discord` entry give the lines Discord shows
under the name (for example `"state": "Pre release"`).

The launcher itself never sets a Discord status; it shows in Windows as **WildHavenGames Launcher** (window title,
shortcuts, Task Manager), apart from the games. If Discord shows "Playing WildHavenGames" while no game is open,
that comes from Discord's own list: remove it under Discord Settings > Registered Games.

The picture is the game's catalog icon, unless `largeImage` names an image uploaded under Rich Presence > Art Assets
in the Discord application (or another https address). The Application ID is public. No secret, token or public key
is needed, so none goes in the launcher. `discordAppId` in `src/config.json` sets one application for every game.

## How games are installed

The catalog (`assets/catalog.json`) lists each game. Installable games are `"type": "package"` with one of two sources:

- **GitHub** (Copper Crater): `"source": { "github": "owner/repo", "branch": "main", "path": "public" }`. The launcher downloads
  that folder of the repository, reads the build number from the game's own `version.json`, and compares it with
  `versionUrl` (the live site) to see when there's a new build. No zips to make.
- **Zip**: `"version": "1.0.0", "package": { "url": "https://…/game.zip", "sha256": "…" }` for games that ship as a zip.
  The download is checked against the SHA-256 (`certutil -hashfile game.zip SHA256`).
- **Build manifest** (native games such as the Godot open world): `"manifestUrl": "https://…/manifest.json"` with
  `"launch": "exe"` and `"entry": "Game.exe"`. The manifest is `{ version, sha256, size, parts: [{ file, sha256, size }] }`;
  the parts sit next to it and are joined into one zip (Cloudflare Pages allows 25 MB a file). Every part and the whole
  zip are checked. A new `version` in the manifest is an update. The game's own build (GitHub Actions in its private
  repo) writes the manifest, so nothing in this repo changes per build. With `"launch": "exe"` the launcher starts the
  program from its install folder instead of opening a game window, and treats the game as running until it exits.

Installed games run from disk in their own window (fullscreen by default, **F11** to switch, **F5** to reload), with
their own saved settings. `globals` in the catalog are handed to the game before it starts, such as Copper Crater's
lobby server (`CC_LOBBY`). A `"type": "web"` entry opens a website in the game window instead.

Copper Crater loads three.js from the jsDelivr CDN, so it needs an internet connection, as online play does anyway.

## Building it yourself

You don't need to, but you can. With Node.js 20 or newer:

```
cd launcher
npm install
npm start                    # run the launcher
npm test                     # run the tests
node build/build-win.js      # build dist/WildHavenGames-Setup.exe and WildHavenGames-Portable.exe
```

`build/build-win.js` works on Windows, macOS and Linux, with no Wine.

Windows SmartScreen warns about the .exe until it's code-signed (a paid yearly certificate). Click **More info → Run anyway**.

## The WHG API (for games)

A game running in the launcher gets `window.WHG`. In a normal browser it isn't there, so check for it and keep the
browser version working without it.

| Name | What it is |
|---|---|
| `WHG.isLauncher` | `true` in the launcher |
| `WHG.launcherVersion` | the launcher's version, such as `"0.1.6"` |
| `WHG.player`, `WHG.guest` | the signed-in player's name (or the guest's), and whether they're a guest |
| `WHG.pc` | `{ ramGB, cpuCores, cpuModel, gpu, platform }`, for sizing the game to this PC. `gpu` can be `null` while the launcher is still reading it |
| `WHG.cache.get(key)` | resolves to the saved bytes (`Uint8Array`) or `null` |
| `WHG.cache.put(key, bytes)` | saves an `ArrayBuffer` or typed array, up to 1 GB an entry and 8 GB a game; resolves to `true` when stored |
| `WHG.cache.delete(key)`, `.list()`, `.size()` | remove one entry; list `{ key, size }`; total bytes |
| `WHG.prebake` | `true` when the launcher opened the game hidden only to prepare its data |
| `WHG.prebakeProgress(text, fraction)` | shows progress on the game's Play button while preparing |
| `WHG.prebakeDone()` | call when preparing is finished; the hidden window closes |
| `WHG.keepAwake(on)` | `true` keeps the PC from sleeping or throttling the game (for example while hosting); `false` lets it go. It also ends when the game closes |
| `WHG.setActivity({ details, state, partySize, partyMax })` | What the player is doing, for their Discord profile (see "Discord status"). Short text, 2 to 128 characters each, such as `{ details: 'Frontline · Calder Basin', state: 'Online match' }`. The launcher sends Discord at most one update every 15 seconds |
| `window.CC_LOBBY` and other catalog `globals` | read-only values from the game's catalog entry |

Keys are 1 to 100 letters, digits, dots, dashes or underscores. Put the game's build in the key (Copper Crater uses
`land-<map>-<build>.bin`). The launcher also clears a game's saved data whenever a new build installs.
Players can see how much each game keeps, and clear it, in Settings.

**Preparing after each install or update.** With `"prebake": true` in its catalog entry (and optionally
`"prebakeMinutes"`, 1 to 180, default 20), the launcher opens the game hidden once after each install or update and
when the player presses **Make it now**. The game decides what to prepare: check `WHG.prebake` at start-up, build
and `cache.put` what it needs, then call `prebakeDone()`. If the player presses Play meanwhile, the preparing run stops and
runs again later.

**Installed games are cross-origin isolated**: pages are served with `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: credentialless`, so `SharedArrayBuffer` and `crossOriginIsolated` work (worker
threads that share memory). Scripts, fonts and data from the web still load (three.js from jsDelivr, Google Fonts),
as long as they don't need cookies.

**Memory.** A page's JavaScript object heap stops at about 4 GB in Electron, and `--max-old-space-size` doesn't raise
it (tested). Typed arrays and `SharedArrayBuffer`s live outside that heap and can use much more (6 GB held in a
test), so keep large world data in them, sized from `WHG.pc.ramGB`.

**Graphics.** Game windows don't slow down in the background, ask Windows for the high-performance GPU on laptops
with two, and use the graphics card even if its driver is on Chrome's blocklist. Players can turn that last part off
in Settings → Graphics (it needs a restart).

## Accounts server (sign-in)

`api/` is a Cloudflare Worker with a D1 database, live at https://wildhaven-api.national-justice.workers.dev
(free plan, which stops rather than bills at a limit). It handles:

- **Email and password** accounts: sign up with email, player name and password; sign in with email or player name.
  Passwords are stored only as salted PBKDF2 hashes and sign-in tokens only as hashes. Wrong passwords are limited to 10 tries per 15 minutes.
- **Sign in with Google**: the launcher opens Google in the player's browser (PKCE, loopback redirect to 127.0.0.1), and the
  server swaps the one-time code for the player's Google identity. A Google account with the same verified email as an
  existing account signs in to that account. It switches on once the Worker has `GOOGLE_CLIENT_ID` (a variable) and
  `GOOGLE_CLIENT_SECRET` (a secret) from a Google OAuth client of type **Desktop app**.

News and the game catalog come from `assets/news.json` and `assets/catalog.json` in this repository, so they need no server.
The server's `/admin/*` routes stay off unless an `ADMIN_KEY` secret of 24+ characters is set.

To redeploy the server from your own computer: `cd api`, `npx wrangler login`, `npx wrangler deploy`.

## Development checks

`WHG_SMOKE=<folder> npm start` opens every screen, saves a picture of each and quits. `WHG_API=http://127.0.0.1:8787` points the launcher at
`npx wrangler dev` in `api/` (put `ADMIN_KEY="..."` in `api/.dev.vars`).

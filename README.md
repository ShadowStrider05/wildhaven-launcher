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
  src/installer.js     downloads, checks (SHA-256), unpacks and updates "package" games
  src/api.js           talks to the WildHaven API (sign-in, news, catalog)
  src/config.json      apiBase: the API address ("" = not set up yet; guests can still play)
  renderer/            the launcher's screens (Library, game page, News, Updates, Settings, sign-in)
  assets/catalog.json  the games the launcher ships with
  assets/news.json     the news it ships with (used until the API is set up)
  build/               icon and the packaging hook
  api/                 the WildHaven API server (Cloudflare Worker + D1), not deployed yet
  test/                node tests for the catalog and installer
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
| Post news or patch notes | Add an item to `assets/news.json` in the launcher repo and push | Shows in every launcher's News and Updates screens |
| Update the launcher itself | Push to `main` of the launcher repo | GitHub builds the Setup .exe on Windows, publishes it as a release, and installed launchers update themselves |

The launcher build runs in `.github/workflows/release.yml` (GitHub Actions, free for public repositories).
Press **Run workflow** on the Actions tab to build without a code change.

## How games are installed

The catalog (`assets/catalog.json`) lists each game. Installable games are `"type": "package"` with one of two sources:

- **GitHub** (Copper Crater): `"source": { "github": "owner/repo", "branch": "main", "path": "public" }`. The launcher downloads
  that folder of the repository, reads the build number from the game's own `version.json`, and compares it with
  `versionUrl` (the live site) to see when there's a new build. No zips to make.
- **Zip**: `"version": "1.0.0", "package": { "url": "https://…/game.zip", "sha256": "…" }` for games that ship as a zip.
  The download is checked against the SHA-256 (`certutil -hashfile game.zip SHA256`).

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

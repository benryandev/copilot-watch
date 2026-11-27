# Copilot Watch

[简体中文](README.zh-CN.md)

Telegram and Discord alerts for Strike copy traders: hear when a copy is close to liquidation, when the wallet you copy has left a position your copy still holds, or when one of its trades wasn't copied.

Built during the Strike Finance hackathon (22–24 Oct 2026). Not affiliated with Strike Finance. Not financial advice.

**Related tools:** [Copilot Check](https://github.com/benryandev/copilot-check) ([try it](https://strike.benryan.com.au)) shows whether a Hyperliquid wallet is worth copying on Strike, and paper-copies it before you risk money. [Strike Copilot](https://github.com/benryandev/strike-copilot) reviews your Strike account and helps you set copies up, by chatting with Claude on your own computer.

## Try it

- **Telegram:** open [@CopilotWatchBot](https://t.me/CopilotWatchBot) and send `/start`.
- **Discord:** [add the bot to your server](https://discord.com/oauth2/authorize?client_id=1561719393992319007&scope=bot+applications.commands&permissions=19456) (permissions: view channel, send messages, embed links), then run `/watch` in the channel where alerts should go.

`/watch` takes a Strike address (`addr1…`), a Strike nickname, or a sub-account ID (Strike app → Sub-accounts → Account ID → copy). An address or nickname watches the main account and every active sub-account; add a sub-account name to watch only that one (`/watch addr1… Sub1`).

| Command | What it does |
|---|---|
| `/watch <account> [sub-account name]` | Start watching; replies with each account's active copies |
| `/status` | Open copies, P&L and distance to liquidation, nearest first |
| `/settings liq=5` | Liquidation alert threshold, 1–20% (a second alert always fires at 2%) |
| `/unwatch <account>` | Stop watching one account |
| `/paper <0x wallet> [size]` | Paper copy a Hyperliquid wallet before copying it for real (no money); `/paper` alone lists this chat's paper copies. A summary arrives daily at 08:00 Brisbane time; the trial page is on [Copilot Check](https://strike.benryan.com.au). |
| `/lang en`, `/lang zh` or `/lang tw` | Language for this chat: English, simplified Chinese (简体中文) or traditional Chinese (繁體中文). Telegram picks Chinese automatically when your app is set to Chinese (traditional for Taiwan, Hong Kong and Macau settings); Discord stays English. |
| `/stop` | Stop everything here and delete this chat's data |

![Copilot Watch alerts in Telegram: a copy 1.9% from liquidation, a copy that would be liquidated before the lead, and a lead trade that wasn't copied](docs/img/alerts.png)

<sub>Sample alerts in the bot's own wording; the numbers are examples and the lead address is made up.</sub>

## Alerts

Checked about every 2 minutes. Each alert fires once per event (a near-liquidation alert can repeat after 6 hours), and says what happened plus the plain options. The first check after `/watch` only records a baseline, so history never triggers alerts.

| | Alert | When |
|---|---|---|
| A1 | Copy near liquidation | Mark within the set % of the copy's liquidation price, again at 2%. Stock and commodity markets add a note that Strike's price keeps moving while the real market is closed and can jump when it reopens. |
| A2 | Orphaned copy | The copy is still open but the lead holds nothing on that market, or holds the opposite side, in two checks in a row. If the lead was liquidated there, the alert says so. |
| A3 | Missed copy | The lead opened or added on a market Strike lists and this account has no copy fill for it within 10 minutes (likely caps, balance or a leverage lock). At most one per market per hour. |
| A4 | Lead close to liquidation | The lead's Hyperliquid cross maintenance margin reaches 60% of account value (Hyperliquid liquidates at 100%), on either the crypto or the stock/commodity account. |
| A5 | Lead moved money out | More than half of the lead's Hyperliquid account withdrawn in 24 hours (matters for fixed-ratio copies, which size off the lead's equity). |
| A6 | Copy liquidated or ended | A copy fill closed by liquidation or auto-deleverage, or the subscription changed to liquidated or stopped. |
| A7 | Copy liquidated before the lead | The copy is within 20% of liquidation and would be liquidated at least 2% (of mark) before the lead's own isolated position on that market, usually because the lead added margin after opening (Strike copies the leverage setting, not added margin). Gives the margin that would match the lead's liquidation price. Cross positions are left out: their liquidation depends on the lead's whole account, which A4 watches. |

### Acting on an alert

Copilot Watch only alerts. Acting would need your Strike API key, and Strike keys can trade with no read-only option, so the bot never asks for one. You act in the Strike app, or pair it with [Strike Copilot](https://github.com/benryandev/strike-copilot), which runs on your own computer with your key. It can add margin to an isolated copy (showing the new liquidation price first), tighten caps or stop the copy, and only after you say yes to each change.

## How it uses Strike

Public, unauthenticated reads only. Copilot Watch never asks for an API key: Strike keys can trade and have no read-only scope.

| Need | Endpoint |
|---|---|
| Resolve `/watch` | `GET /v2/account?blockchain_address=`, `GET /v2/account?account_id=`, `GET /v2/account/by-nickname?nickname=` |
| Which leads an account copies | `GET /v2/copy/leaderboard?status=active` (also `liquidated`, `stopped` when a copy ends) |
| Copied positions with mark and liquidation price | `GET /v2/copy/positions?account_id=` (fallback: `GET /v2/positions` + `GET /price/v2/premiumIndex`) |
| Copy fills, liquidations, ADL | `GET /v2/history/fill?account_id=` (`client_order_id` = `copy:<subscription>:…`, `auto_close_type`) |
| Markets and the Hyperliquid twin of each | `GET /v2/markets` |
| Lead side (Hyperliquid info API) | `clearinghouseState` (main and `xyz` dex), `userFillsByTime`, `userNonFundingLedgerUpdates`, `meta` |

## How it runs

A Cloudflare Worker (`src/worker.js`) with these entry points:

- `POST /telegram`: Telegram webhook, checked against a secret header (constant-time compare). Direct messages only.
- `/api/paper`: create and read Paper Copy trials for Copilot Check (CORS limited to strike.benryan.com.au; rate-limited; trials expire after 30 days).
- `/race/…`: the time-trial leaderboard for the Copilot Check ecosystem game (see [Race leaderboard](#race-leaderboard)).
- `POST /discord`: Discord HTTP interactions, Ed25519 signature and timestamp checked; replies are deferred and then edited, alerts are posted to the channel. Mentions are always disabled and Strike-supplied names are markdown-escaped.
- A cron every 2 minutes (`src/poll.js`) reads each watched account once and each lead once, however many chats watch them, diffs against the stored baseline, and sends alerts. A lead that Hyperliquid doesn't answer for is skipped for that round, never read as "holds nothing".
- A daily cron at 22:00 UTC (08:00 Brisbane, `src/paper-daily.js`) sends each chat a one-line summary of its paper copies.

State lives in Workers KV. `core/` (HTTP with backoff, Strike and Hyperliquid clients, market map) is shared with [Copilot Check](https://github.com/benryandev/copilot-check) and copied in by `pnpm sync-core`; a test checks the copy against its hash.

## Race leaderboard

A track takes ranked laps only when its registry entry carries all of `checkpoints`, `length`, `minMs`, `maxSpeed` and `segMaxSpeed`. An id the registry does not hold, or holds without all five fields, answers `unknown_track`, so an absent limit never means no limit. Best lap per name for the RealFi racetrack in the ecosystem game (`src/race.js`; the track registry is `src/tracks.json`, a copy of copilot-check `ecosystem/tracks/tracks.json` made by `pnpm sync-tracks`; `src/race-tracks.js` reads it). CORS is limited to `https://strike.benryan.com.au` and `http://localhost:8766`.

| Endpoint | What it does |
|---|---|
| `GET /race/top?track=realfi-v1` | `{track, top: [{name, ms, at}]}`, the 10 fastest. No ids or IPs. |
| `GET /race/ghost?track=realfi-v1` | `{track, ghost: {name, ms, splits, trace, at}}` for the fastest lap, or `ghost: null`. `trace` is the lap's path for the ghost car (`[[t ms, x, z, heading], …]`, ten a second) or `null` for laps posted before ghosts existed; the page then rebuilds a ghost from the splits along the track's centreline. |
| `POST /race/time` | Body `{track, name, ms, splits, trace, device?}`, `splits` being the cumulative time in ms at each checkpoint, `trace` the lap's path for the ghost (required since 1 Nov 2026: 2 to 600 samples (400 until 11 Nov 2026), times increasing and inside the lap, no two samples further apart than 29 m/s allows plus rounding slack (positions are rounded to 0.1 m and a landing moves the car a little between frames), the same limit over any second, starting within 1 s of the line and ending within 1.5 s of it, covering at least 70% of the lap length; else `bad_trace`), and `device` the page's device token (16 random bytes as hex, made once and kept in the browser's storage) so that two people behind one public address each get their own row; a missing or malformed token keys the row by the address alone, as the page did before 4 Nov 2026. Replies `{ok: true, rank, best, top}`: `rank` is where the player's best now sits (1-based, `null` outside the top 100), `best` is true when this time became a new best on the board. Errors are `{error}` with 400 (`unknown_track`, `bad_name`, `rude_name`, `bad_splits`, `bad_ms`, `bad_trace`, `lap_too_fast`, `segment_too_fast` + `segment`), 403 (`origin`), 409 (`address_full`: the address already holds five rows and this post would add a sixth), 413 (`too_large`) or 429 (`rate`, with `Retry-After`). |
| `DELETE /race/time` | Admin only (`x-race-admin` header). Removes by `id` or `name` (case-insensitive) from `track`, given in a JSON body or the query string. `{ok, removed}`. |
| `POST /race/event` | Body `{track, kind, ref?}`, `kind` one of `open`, `loaded`, `drive`, `found`, `start`, `finish` (sent by the page with `sendBeacon`); `ref` is the referring page's host, on `open` only. 204, nothing stored about the visitor beyond a hashed key that expires after 2 days. A counted `open` also writes one `race open` log line (track, country, network name, browser kind, referrer host; no address), kept 3 days: read with `pnpm run tail` or Workers Logs in the dashboard. `post` is counted by the worker when a time is accepted. |
| `GET /race/stats?track=realfi-v1&days=14` | Admin only. `{track, days: [{day, open, loaded, drive, found, start, finish, post}]}`, newest UTC day first: visitors per day who reached each stage, each counted once per stage per day (`loaded`: the page's loader finished; `drive`: the first throttle press; both since 27 Nov 2026). Kept 90 days. From 27 Nov 2026 each counted visit is its own key (`race:n:<track>:<day>:<stage>:<random>`, nothing about the visitor) and a day's count is a list of them, so stages landing together no longer overwrite each other; days counted before then are read from the old one-key total (`race:stats:<track>:<day>`) and added. |

Checks: the track must be known; the name is 1–20 characters once invisible and bidi characters are stripped and spaces trimmed, has no control characters and passes a short rude-word list (case, accents, l33t and separators like `f.u.c.k` undone first; words like "cunt" only match whole, so Scunthorpe passes). There is one split per checkpoint, strictly increasing, and every segment, the last one to the line included, must take at least its length ÷ 30 m/s (the car tops out at 24 m/s). A lap must be at least the track length ÷ 30 m/s and under 30 minutes.

Limits: five posts per address every 10 seconds (an office's worth; a sixth gets 429 with `Retry-After`). Every post that parses as JSON counts, valid or not, so probing the checks is slow; the IP is kept only as a hash in a key that expires after 60 s (KV's minimum). One KV key per track (`race:top:<track>`) holds the top 100: one entry per name (compared case-insensitively), one per player (a hash of the address and the device token, or of the address alone for a post without one) and at most five per address, sorted by time and then by who set it first. The row keeps those hashes and nothing else about the poster; they are never sent out. Bodies over 24 KB are refused (16 KB until the trace cap went to 600 samples, 11 Nov 2026). Two posts landing in the same instant can race on that key (last write wins); fine at this scale.

The admin token is a Worker secret, which Ben sets himself: `pnpm dlx wrangler@4 secret put RACE_ADMIN_TOKEN`. Without it, deletes are refused. With the header, `GET /race/top` also returns `all` (every entry, with ids) instead of `top`.

```sh
curl -X DELETE 'https://copilot-watch.benryan.workers.dev/race/time?track=realfi-v1&name=SomeName' \
  -H 'x-race-admin: YOUR_RACE_ADMIN_TOKEN'
```

No `wrangler.toml` change is needed: it uses the existing `KV` binding.

## Leaderboard writer

Every board (each race track, each arcade game) has one writer: a `Boards` Durable Object in copilot-world, one object per
board key (`race:top:<track>`, `arcade:top:<game>`). It applies posts and deletes one at a time with the rules above, so two
posts close together can no longer erase each other, and reads come from it, so a new time shows at once. Before this
(until 6 Nov 2026) each board was read, changed and written back in KV, whose reads can be about a minute stale.

- **The switch** is `BOARD_WRITER = "do"` in `wrangler.toml` `[vars]`. Without it (tests, local dev) the boards use KV directly.
- **The mirror:** after every change the object also writes the board to its KV key, so KV is always current and a rollback
  of either worker loses nothing.
- **On first use** an object copies its board from KV once.
- **Turning it off:** remove the var and `pnpm run deploy`. Posts then go to KV again and the objects' copies go stale.
- **Switching on (the first time or again):** do it at a quiet time. About two minutes after copilot-watch is deployed, run
  `sh scripts/board-check.sh race:top:realfi-v1 race:top:lagoon-v2 arcade:top:flappy-coin`: it lists any row KV holds
  that the writer doesn't (a post that went straight to KV in the deploy window). Re-add those by hand before the next post.
  Every new track or game adds its key to this list and to the reseed below.
- **Turning it back on:** reseed first, then deploy with the var. Reseed makes every object drop its copy and copy KV again:

```sh
curl -X POST https://copilot-world.benryan.workers.dev/board/reseed \
  -H 'x-race-admin: YOUR_RACE_ADMIN_TOKEN' -H 'content-type: application/json' \
  -d '{"keys":["race:top:realfi-v1","race:top:lagoon-v2","arcade:top:flappy-coin"]}'
```

- **If the writer is down,** posts and reads answer 503 `board_busy` (no fallback to KV). The site keeps an unposted lap
  offered, so the player posts again.
- **Logs** (Workers Logs, 3 days): `race post` / `arcade post` for every accepted post, `board mirror failed` if a KV
  mirror write fails (the next change rewrites it).

## Arcade boards

Score boards for the arcade cabinets in the ecosystem world (first cabinet: Flappy Coin by IBuyTheTop, 1 Nov 2026). Same origin rules, name checks, rate limit shape and admin header as the race board; `src/arcade.js`.

| Route | What |
|---|---|
| `GET /arcade/top?game=flappy-coin` | `{game, top: [{name, score, level, won, at}]}`, the best ten. With the admin header: `all` (every row, with ids and the run's `ms`). |
| `POST /arcade/score` | Body `{game, name, score, level, won, ms, device?}`; `ms` is the run's play time and `device` the page's device token (16 random bytes as hex, made once and kept in the browser's storage, the same one the race board gets) so that two people behind one public address each get their own row. A missing or malformed token keys the row by the address alone, as the page did before 4 Nov 2026. Replies `{ok, rank, best, top}`: `rank` is where the player's best now sits (1-based, `null` outside the top 100), `best` is true when this score became a new best on the board. Errors are `{error}` with 400 (`bad_json`, `unknown_game`, `bad_name`, `rude_name`, `bad_score`, `bad_level`, `bad_won`, `bad_ms`, `too_fast`, `level_too_fast`, `level_score`), 403 (`origin`), 409 (`address_full`: the address already holds five rows and this post would add a sixth), 413 (`too_large`) or 429 (`rate`, with `Retry-After`). |
| `DELETE /arcade/score` | Admin only. Removes by `id` or `name` from `game` (JSON body or query string). `{ok, removed}`. |

A score is only a number, so the checks are about pace, not proof: `score ≤ 40 × seconds`, `ms ≥ 6 s × (level − 1)`, `score ≥ 80 × (level − 1)`, level 1 to 10, `won` only on level 10, score at most 2600, run under 30 minutes. Five posts per address every 10 s (an office's worth; a sixth gets 429 with `Retry-After`), valid or not, however many devices they come from, because a token is free to mint. The IP is kept only as a hash in a key that expires after 60 s (KV's minimum). Top 100 kept per game in `arcade:top:<game>`: one row per name (compared case-insensitively), one per player (a hash of the address and the device token, or of the address alone for a post without one) and at most five per address, sorted by score and then by who set it first. The row keeps those hashes and nothing else about the poster; they are never sent out.

## Project submissions

The form at `https://strikedrive.xyz/submit/` posts here (`src/submit.js`); same CORS origins as the race board.

| Endpoint | What it does |
|---|---|
| `POST /submit` | Body `{type: "new"\|"update", listing, name, tagline, category, uses[], description, site, x, github, logo, contact, notes, permission: true, company, elapsed}`. Checked (lengths, https links, a github.com link for `github`, an X handle, a known category and uses), stored as `sub:item:<at>-<id>` for 180 days, and sent to `SUBMIT_TG_CHAT` on Telegram as plain text. `{ok: true, id}`. Errors: 400 `bad_field` + `field`, 403 `origin`, 413 `too_large`, 429 `rate` (3 an hour per IP), 503 `busy` (30 a day in total). A filled `company` honeypot or `elapsed` under 3 s gets `{ok: true}` and is dropped. |
| `GET /submit/list` | Admin only (`x-race-admin`). `{items}`, every stored submission, newest first. |

Nothing goes live from here: an approved project is added by hand to copilot-check `ecosystem/js/projects.js` and the site redeployed. The alert chat is a Worker secret: `pnpm dlx wrangler@4 secret put SUBMIT_TG_CHAT`. Without it, submissions are still stored.

## Competition (Circuito Enzo)

A fastest-lap competition on `enzo-v1` (`src/comp.js`, id `enzo-2026`): new entries until 00:00 UTC 16 December 2026,
corrections until 00:00 UTC 17 December, entries kept until 31 January 2027. The board as it stood at the close is kept until
then on the KV path; in the board's writer (copilot-world's Durable Object) it has no expiry and stays until the last
`DELETE /comp/entries` drops it. While `enzo-v1` is in `CLOSED_TRACKS` every `/comp/` route answers `404 not_found`, as an
unknown route does, and every `/race/` route as for a closed track, unless the request carries the organiser's preview key
(`x-race-preview`) or the admin header (`x-race-admin`, which opens the closed track for that request only).

| Route | What |
|---|---|
| `POST /comp/enter` | Body `{comp, device, name, x, wallet, follows, adult, confirm?}`. A wallet given as an ADA handle (`$name`) is looked up at the handle service (5 s timeout) and answered `{ok: false, confirm: {handle, address}}` until the page sends that address back as `confirm`. Saved: `{ok: true, entered: true}`. Errors: 400 field codes, 403 `origin`/`closed`/`full` (100,000 entries), 404 `handle_unknown`, 409 `name_held` (a new entry, or a change of name, to a board name another device holds on the board; a correction under the entry's own name is never refused), 429 `rate`, 503 `handle_unavailable` (also past 5,000 handle lookups a UTC day across all visitors) / `board_busy`. |
| `GET /comp/entered?comp=&device=` | For this device's own entry `{entered: true, name, wallet, lap}`: the board name and the prize address elided (first 12 characters, an ellipsis, last 6), so the page can confirm the entry after a reload. Otherwise `{entered: false, lap}`. `lap` says whether a row on the board carries this device's key (one board read). Never the X handle, the ADA handle or the whole address; the device token is the only key. The token travels in the query string, so it reaches Cloudflare's invocation logs (the account owner's only). That is acceptable: the answer is `no-store` and never cached, and the token is a random number that unlocks only the device's own name and elided address. |
| `GET /comp/standings?comp=` | Admin only. The board joined to entries until five eligible laps are found (35 entry reads a request: `truncated`, `next` and `nextFound` say where to go on with `from` and `found`). `snapshot=1` after the close reads the board as it stood at the close. Each row carries its entry, its splits and trace, and for a handle entry `handleNow` and `handleMoved`. `others` lists the rows walked without an entry (`name`, `ms`, `postedAt`, `splits`, `trace`), so a lap a copy may have come from is in the file the lap review reads. |
| `GET /comp/board?comp=` | Admin only (works while the track is closed). Every row on the board as `{name, ms, postedAt, splits, trace}`, no private field, one board read; `snapshot=1` after the close as for the standings (the frozen copy, else the live board before the close; `source` says which). The lap review compares the laps it reviews with every row in it. |
| `GET /comp/entries?comp=` | Admin only. Entries 35 at a time, with `cursor`. |
| `DELETE /comp/entries?comp=` | Admin only. Deletes 35 a call; repeat until `done: true`, which also drops the board put aside at the close. |
| `GET /comp/preview-key` | Admin only. The organiser's preview key and link (16 hex derived from the admin token: a new token makes a new key). |

On `enzo-v1` each board row also keeps `dk`, a hash of the posting device's token (no address in it), so a lap stays tied to
the entry when the device changes network, and a name held by one device is refused to another (`409 name_taken`). The row's
`dk` never leaves the worker. A lap whose path matches a row another device posted is refused `409 copied_path` (`src/path-match.js` `copyVerdict`: both
ways 95% of the samples within 0.3 m, or half of its samples within 0.05 m, or a stretch of 200 m within 0.1 m), checked inside
the board's writer against every row with the full comparison (the refusal's log line names the signal, its value and the matched rank). A copy of a lap that has since left the board cannot be
detected. On `enzo-v1` the post budget, the five-row cap and the player key
count an address by its network (IPv4 whole, IPv6 by its /64). The board's writer (copilot-world `Boards`) puts the board aside on the first post at or after
the close; deploy copilot-world before or with this worker, or Enzo rows are stored without `dk` and the name lock is off.

## Privacy

Stored per chat: the Telegram chat id or Discord channel and server ids, the user id that set the watch (Discord permissions), the accounts watched, the alert threshold and language, and per account the last 200 fill ids and open copies seen (public data). Alert text is stored only when Telegram or Discord can't take it, for up to an hour so it can be resent; logs carry counts only. `/stop` deletes the chat's data; accounts no longer watched by anyone are deleted with it. Usage is kept as daily totals with no ids attached (new chats, `/stop`s, paper copies made, arrivals from the Copilot Check link), for 400 days. Race leaderboard: the name, lap time, checkpoint splits and when it was set, for the top 100 per track; no IPs or account ids. Race funnel: daily counts only, plus a hashed visitor key per stage that expires after 2 days. Project submissions: what the form asks for (including the contact given), for 180 days; no IPs. Competition entries: the board name, X handle, wallet address and the ADA handle if one was given, keyed by a hash of the device token, until 31 January 2027; a hashed network key per day for the entry and lookup limits (2 days); never returned by a public route, except to the holder of the device's own token: its board name and the address elided.

## Limits

- Per chat: 5 accounts, 10 commands a minute. Per Discord server: 3 channels; per Discord user: 3 channels. Paper copies: 3 per chat, 500 in total. In total: 300 chats (a prototype limit). Each 2-minute run reads at most ~900 public endpoints; accounts and leads beyond that roll over to the next run. In Discord, the commands that change a watch need Manage Server by default (server admins can widen that in Server Settings → Integrations), and only the person who set a watch or a member with Manage Server can change or stop it. Names taken from Strike are stripped of link and mention characters.
- Strike's copy list can lag up to 10 minutes, so a brand-new or just-stopped copy can take that long to show.
- Caps, exclusions and leverage settings aren't public, so a missed-copy alert can only say "likely caps, balance or a leverage lock".
- Hyperliquid rate-limits by IP and Workers share IPs; a busy round skips the lead rather than guessing.

## Run it yourself

```sh
pnpm test                      # node --test, no dependencies
pnpm sync-core                 # copy core/ from ../copilot-check
pnpm sync-tracks               # copy src/tracks.json from ../copilot-check ecosystem/tracks/tracks.json
pnpm dlx wrangler@4 secret put TELEGRAM_TOKEN            # and DISCORD_TOKEN, TELEGRAM_WEBHOOK_SECRET
pnpm deploy
node scripts/set-telegram.mjs  # webhook, commands, description
node scripts/register-discord.mjs --guild <id>   # or --global
node scripts/register-discord.mjs --set-endpoint https://<worker>/discord
node scripts/stats.mjs         # usage counts (no ids)
```

Tokens are read from `.secrets/` (git-ignored) and never printed.

## Licence

MIT. Not financial advice. Not affiliated with Strike Finance. Past results don't predict future ones.

Built by [Ben Ryan](https://benryan.com.au).

## Accounts (public identifiers, not secrets)

- Telegram bot: [@CopilotWatchBot](https://t.me/CopilotWatchBot)
- Discord application ID: `1561719393992319007`
- Discord public key: `50e537c588ad61fa8b38b6ced330efecd368c0c74f351ea710808beba8d6cb48` (verifies interaction signatures)
- Discord test server ("Copilot") guild ID: `1561721893071880303` (slash commands are registered globally; the guild ID is only for testing with `--guild`)
- Cloudflare: Workers Paid account; KV namespace `copilot-watch` (`22fd6ef1fa074edea7689bdaa2b5378f`); Worker at `copilot-watch.benryan.workers.dev`.

## copilot-world (multiplayer room)

A second worker in this repo, `copilot-world` (`wrangler.world.toml`, entry `src/world-worker.js`, logic in `src/world.js`), holds the live room for the ecosystem map's multiplayer: who is driving, where, under what name. It is deployed separately (`pnpm run deploy:world`) so that nothing here can take the alerts down. One Durable Object named `main`, hibernating websockets, nothing stored but kick blocks and the socket attachments that rebuild the roster after a wake-up.

| Route | What |
|---|---|
| `GET /ws` (websocket) | The room. Same origins as the race API; refused with 503 `off` while the KV key `world:off` exists.  Frames are described below the table.
| `GET /presence` | `{online, zones, version}`, public, CORS for the race origins. |
| `GET /who` | Admin (`x-race-admin`): `{online, who: [{id, name, colour, x, z, since}]}`. Never addresses. |
| `POST /kick` | Admin: `{id?, name?, minutes = 60}` closes matching sockets and blocks that session and address hash for the period. |
| `POST /restart` | Admin: resets the room object so it picks up the latest deploy (a busy object otherwise keeps old code; everyone reconnects within a second). `GET /presence` shows `version` so you can tell. `pnpm run deploy:world` does this for you; `pnpm run restart:world` on its own. |
| `GET /load-key` | Admin: `{key}`, the load room's key (below). The only place it is returned. |
| `POST /load-open` | Admin: opens the load room for 30 minutes (KV `world:load:on` with a 30 min expiry). |
| `POST /load-close` | Admin: closes it (deletes the key) and drops the load room's sockets. |

**The load room** (13 Nov 2026). A second object, `load`, for load tests on Cloudflare that no visitor sees. It is **closed by default**: every `room=load` route also needs the KV key `world:load:on` (set by `POST /load-open`, 30 min), otherwise 403 `closed` (a wrong key is still `forbidden`), and the object closes its own sockets within 10 s of the key going. `/ws?room=load&key=<key>` reaches it; a missing or wrong key is 403 `forbidden`, never the main room, and any other `room` is the main room. The key is 16 hex of SHA-256 over `world:load:` and `RACE_ADMIN_TOKEN` (the competition's preview key uses another prefix), compared in constant time. In the load room only, `x-load-ip` names a socket's address (so one machine can hold hundreds of sockets; a browser there keeps its own address and the cap of 4), and it holds 300. `GET /presence?room=load` needs the key or the admin header; `/who`, `/kick` and `/restart` take `?room=load` with the admin header (`POST /restart?room=load` drops only the load room's sockets); `/announce` always goes to `main`. `world:off` closes both. The site joins it with `?room=load#lk=<key>`. Tool: `tools/load/world-load.mjs` (key from the env var `LOAD_KEY`).

**Room protocol.** Frames are small JSON.

Client: `hi {name?, owner?, zone?, device?, car?, raceTracks?}`, `p {x, z, h, s, j?, l?}` (10 Hz moving, 1 Hz still; `l` is 1 while the car is on a track's bridge deck and left out otherwise, any value but 0 or 1 is a bad frame, and other unknown fields are dropped), `name {name}`, `ping {echo, back?, held?}` (`back` is the last pong's `now` and `held` how long the page held it, so the room times the round trip on its own clock), plus the `race.*` frames.

Server: `ok {id, name, colour, now, peers, zones, race}`, `s {now, p: [[id, x, z, h, s, j, l, age], …], o?}` at most every 100 ms (`l` is 1 for a car on a bridge deck and 0 otherwise, always present since 13 Nov 2026 so that `age`, the ms the pose waited in the room before this snapshot, can follow it; the page times each pose as `now − age` through its ping clock; `ok.peers[]` carries `l: 1` the same way; with more than 60 movers in a zone each player gets its own row, its nearest 40 movers, kept until beyond rank 48, and its race mates, and `o` lists the ids it stops sending so the page puts those cars away), `join {id, name, colour, zone}`, `leave`, `rename`, `n {online, zones}` (since 13 Nov 2026 at most once a second while the count changes and once more when it settles; a page that says `batch: true` in `hi` gets joins and leaves gathered into one `roster {join?: [views], leave?: [ids]}` per flush instead of single `join` and `leave` frames, which pages from before still get), `named`, `record {name, ms, track, trackName}`, `pong`, `err {error, why?}`.

Poses outside 400 m of the origin, over 256 bytes or faster than 20 a second are dropped; three bad frames in a row close the socket; 4 sockets per address (checked at open, before any `hi` can dedupe, so a fifth tab from one address is refused with `ip` until the reaper clears a stale socket, up to 60 s); 300 in the room.

- **`zone`** is set once, on `hi`, and is `hub` or a key of `src/tracks.json` (open or not, so a venue page can join before its track opens). Anything else is `hub`, as is a missing zone, so old clients are hub players. A player gets `s`, `join`, `leave` and `rename` for their own zone only. `ok.peers[].zone` and `join.zone` carry the zone, and `ok.zones` and `n.zones` carry the joined count per zone (`{hub: 2, "realfi-v1": 1}`, empty zones left out). `online` stays the whole room.
- **`device`** is a 32-hex token the browser keeps in local storage. It is never broadcast or logged. A second `hi` with the same device closes the older socket: it first gets `err {error: "dup", why}`, then `close(4001, "dup")`. **A client must not reconnect after a 4001 `dup` close** (or an `err dup`): the other tab would reconnect and close this one, for ever. A missing or malformed device dedupes nothing.
- **Other drivers hidden** (13 Nov 2026). A page that hides them says `others: false` in `hi` (kept in the attachment as `oh: 1`) or sends `others {show}` at any time; the room then sends it no pose snapshots. Its own car is still sent to everyone, and joins, leaves, counts, records and race frames still reach it.
- **Race times come from each driver's page** (13 Nov 2026). `race.cp {i, el?}` and `race.fin {ms, el?}` carry `el`, the ms from the page's own release at Go on its own clock. The room ranks by `el` when it is plausible (a finite number, at least the track's floor for that distance, after the driver's last time, no more than 0.7 s after and no more than 1.2 s before the room's own stamp), and by its own stamp otherwise or when a page from before sends none. `ms` stays the lap time for the card. The dead-heat window (100 ms) and the running order compare the times used. Round two (13 Nov 2026): the 1.2 s is now a cap; each driver's early allowance is its worst round trip measured in the last 30 s plus the room's worst lag in that window (its snapshot timer running late) plus 150 ms, and the cap when nothing was measured. A checkpoint or finish is ignored for its floor, like an out-of-order one, only when it has no plausible page time and its room stamp plus that driver's allowance (the cap when it sent no page time) is under the floor too (the registry holds no gate positions, so the room does not check where the car is). A race is ranked by page times only when every racer still in it gave a plausible one for every time; otherwise everyone is ranked by the room's stamps. A toggle of `others` over the rate still sets the state.
- **Races are hub-only.** Every `race.*` broadcast goes to hub players, `ok.race` is `null` for a venue, and `race.open` or `race.join` from a venue is refused with `err {error: "race_zone", why}`.
- **A race runs on the host's track** (7 Nov 2026). `race.open {track}` names the host's active track, which must be one of `WORLD_RACE_TRACKS` (`realfi-v1`, `lagoon-v2`, each open in the registry, or the import throws); anything else is refused with `err {error: "race_track", why}` and no race opens. The race keeps its track: `race.open` and `ok.race` carry `track`, the stored race keeps it across a restart (a race stored without one is RealFi), and checkpoints and the finish count that track's checkpoints (RealFi 5, the Lagoon 11). Still one race at a time. A page that knows about tracks says `raceTracks: true` in its `hi` (kept in the attachment as `rt: 1`); a page from before tracks races on `realfi-v1` (any track it sends is ignored), and hears nothing of a race on any other track (no invite, grid, go, positions or end, `ok.race` null). Its open or join while such a race is on is refused with `race_zone`, whose `why` such a page shows (reload to join it while the race is open, to join the next one once it has started). RealFi races reach everyone.
- **`record`** announces a new #1 to every zone, with `track` (the id) and `trackName` (from the registry).

Names go through the leaderboard's `cleanName`/`isRude`, then a reserved list (just `BenRyan`, Ben's own handle, since 31 Oct; any other Ben or Shan may be themselves): anything refused becomes `Driver NN`; two live players asking for the same name get `Name` and `Name (2)`. The owner token (`WORLD_OWNER_TOKEN` secret, sent as `owner` in `hi` or `name`) unlocks every reserved name; a guest token (`WORLD_GUEST_TOKENS` secret, JSON `{"<token>": ["Shan"]}`) unlocks only the names listed against it. The page stores either from `#owner=<token>` in the URL, so a person can be sent a link. Rotate by changing the secret. Secrets: `pnpm dlx wrangler@4 secret put RACE_ADMIN_TOKEN -c wrangler.world.toml` and the same for `WORLD_OWNER_TOKEN`.

Emotes (1 Nov 2026): a socket sends `{t: 'emote', e: 0..4}` and the room relays `{t: 'emote', id, e}` to everyone else, at most two a second per socket (more are dropped like a pose flood; anything that isn't an integer 0 to 4 counts as a bad frame). The page draws the five: wave, party, fire, flag, thumbs up.

Local: `pnpm run dev:world` (port 8787, test tokens) and `node qa/world-smoke.mjs` in another shell. Kill switch: `pnpm dlx wrangler@4 kv key put world:off 1 --namespace-id 22fd6ef1fa074edea7689bdaa2b5378f --remote` (delete the key to resume).


# Hlídač pronájmů

**Get new flat-rental listings from all the big Czech real-estate portals in one place, judged by AI against your own requirements, as a Telegram message within minutes.**

> 🇨🇿 **Hlídač pronájmů bytů.** Sleduje nové nabídky pronájmů na Sreality, Bezrealitky, UlovDomov, iDNES Reality, Bazoši, RealityMixu, Realingu, Flatiu, RE/MAXu, ve veřejných Facebook skupinách a v e-mailových upozorněních. Každý nový inzerát přečte AI (text i fotky) a porovná ho s vašimi požadavky napsanými obyčejnou češtinou. Vhodné byty pošle do Telegramu i s celkovými měsíčními náklady, dojezdem MHD do centra, nočním spojením a návrhem zprávy pronajímateli. Nastavené pro Brno, funguje pro jakékoli české město.

A self-hosted tool for one person or household looking for a flat. Good flats are often gone within hours, and the offers are spread over a dozen portals, agencies and Facebook groups; this bot watches all of them for you.

## What you get

- **One feed from 13 sources:** Sreality, Bezrealitky, UlovDomov, iDNES Reality, RealityMix, Bazoš, Realingo, Realitify, Flatio, Bravis, RE/MAX, public Facebook groups, and the alert e-mails of watchdogs such as Realitní pes (which cover portals that can't be read directly).
- **AI that reads every listing like you would:** it reads the text and photos and judges the listing against your requirements, written in your own words ("a couple, we need room for a desk", "everything paid monthly counts"). No keyword lists. Verdict `match` / `maybe` / `no`, score, pros, cons and warnings (hidden costs, possible scams).
- **The real monthly cost:** rent + fees + energy, with an estimate for what the listing leaves out, plus the deposit, commission and upfront cost.
- **Public transport:** door-to-centre time on a weekday morning, the nearest stops, and whether you can get home from the centre at night, computed from the region's open timetables (GTFS).
- **One alert per flat:** copies of the same flat on several portals are grouped. Price drops and removed listings are followed up.
- **Contacting the landlord from your phone:** a polite Czech message draft signed with your name, with buttons for SMS, WhatsApp and e-mail with the draft filled in.
- **Dashboard:** all listings with filters, map, photo gallery, price history and source health, on your private network.
- **It watches itself:** blocked or broken sources are reported to a separate chat; a helper can propose a parser fix that you approve in Telegram.

## How it works

1. Each portal is polled at random intervals (e.g. every 8–12 min by day for the big ones), one request at a time.
2. New listings go through a cautious pre-filter that rejects only clear misses (layout, size, price, distance, all with a margin).
3. Copies of a flat already known are grouped with it, so you get one alert per flat. Copies are recognised by their photos (fingerprints that survive resizing and recompression), the same description text, or the same street or phone with matching layout, area and rent. Clear contradictions (another layout or street, area or rent far apart) keep flats apart even when they share a photo. When the evidence is unclear and the other copy was already alerted or turned down, the AI compares the two listings and their photos.
4. The AI judges the rest, with travel times and night connections computed by the bot as extra facts.
5. Matches and maybes arrive on Telegram; everything is stored in SQLite and shown on the dashboard.

On the first run every source is **seeded**: listings already online are stored without alerting, so you don't get hundreds of messages. To have the AI go through them once and send you one summary of those that fit, run `npm run backlog` (see [Setup](#setup)).

## What you need

| | Needed for | Cost |
|---|---|---|
| A Linux machine with Docker Compose that runs all the time (a small VPS or a home server) | everything | — |
| A Telegram bot (from [@BotFather](https://t.me/BotFather)) | alerts | free |
| A ChatGPT subscription and the [Codex CLI](https://github.com/openai/codex) | AI judging (optional, but it's the point) | your subscription |
| An [Apify](https://apify.com) account | public Facebook groups (optional) | free plan: $5/month of credit |
| A dedicated Gmail inbox with an app password | alert e-mails and landlord replies (optional) | free |
| Tailscale or another private network | the dashboard from your phone (optional) | free |
| [Claude Code](https://claude.com/claude-code) on the host | self-fix proposals (optional) | your subscription |

## Setup

1. `cp .env.example .env` and fill in `TELEGRAM_BOT_TOKEN`.
2. `cp config/profile.example.yaml config/profile.yaml` and edit it: your requirements, budget, layouts, number of occupants, where you search (see [Your city](#your-city)), your name and phone for message drafts, and Facebook groups.
3. For AI judging, set `AI_PROVIDER=codex` in `.env` and log the bot in once (see [AI](#ai)).
4. `docker compose up -d --build`, send `/start` to the bot, put the chat id it replies with into `TELEGRAM_CHAT_ID`, and `docker compose up -d` again. For a separate chat for errors, add the bot to a group, send `/start` there and set `TELEGRAM_OPS_CHAT_ID`.
5. Optional, once the sources have seeded (after about an hour): `docker compose run --rm --no-deps -T rentals node src/cli/backlog.ts` to have the AI judge what was already online.

## Your profile

Everything about what you look for is in `config/profile.yaml` ([example](config/profile.example.yaml)):

- `requirements`: plain-language text, Czech or English. The AI reads it for every listing, so write what really matters: who lives there, how you use the rooms, what breaks the deal.
- `dispositions`, `minAreaM2`, `maxTotalMonthlyCzk` and the tolerances: the hard limits. The pre-filter rejects only clear misses; the AI judges the borderline cases.
- `occupants`: charges per person and energy estimates are counted for this many people.
- `costEstimates`: what the AI adds when a listing leaves a monthly cost out (electricity, energy with heating, service charges), as a CZK range. Left out, energy scales with `occupants` and service charges are estimated for your city.
- `nightConnectionRequired`, `nightMaxGapMin`: don't alert places you can't get home to from the centre at night.
- `softPreferences`: nice-to-haves that raise the score.
- `sender`: your name, phone and grammatical gender for the Czech message drafts. They are added in code and never sent to the AI.
- `facebook.groups`: public groups to read.

## Your city

Where you search is set entirely in the profile; the example is set up for Brno. A few address parsers have extra handling for Brno's district names; elsewhere addresses are read as written.

- `area`: the city, the centre that travel times are measured to (name and GPS), the search radius, the maximum travel time, the morning arrival and night time windows, and `transitGtfsUrl`, the region's open GTFS timetables (Brno: IDS JMK; Prague: `https://data.pid.cz/PID_GTFS.zip`).

  Public transport has only been tried with Brno's IDS JMK feed. The code reads standard GTFS, so another region's feed should work, but check the results (a few travel times against the official journey planner, the night-connection text) and expect to adjust things: unusual route types, a bigger feed (a large region such as Prague may need more than the builder's 1 GB memory limit in `src/geo/timetables.ts`), or a centre that needs a different radius. Without a usable feed, leave `transitGtfsUrl` out and set `nightConnectionRequired: false`.
- `portals`: where each portal searches (Sreality district ids, iDNES / RealityMix / RE/MAX URL paths, Bazoš postcode and radius, Flatio and Realitify city). Copy the values from the portal's own rental search for your city; the example file shows where. A portal left out is skipped. Bezrealitky, UlovDomov and Realingo search around `area.center` and need nothing there; Bravis is a Brno agency.
- `facebook.groups`: your city's public rental groups. `npm run fb-survey -- --days 2` judges the last two days of every group and reports how many posts were offers that fit you, so you can keep only the useful groups.

## Sources

| Source | How it's read |
|---|---|
| Sreality, Bezrealitky, UlovDomov, Realingo | the sites' own JSON / GraphQL APIs |
| iDNES Reality, RealityMix, RE/MAX, Flatio, Bravis | HTML pages |
| Bazoš | RSS feed |
| Realitify | its public MCP server |
| Facebook | public groups through the Apify actor `apify/facebook-groups-scraper` |
| E-mail | alert e-mails in a dedicated Gmail inbox (IMAP) |

Details are fetched only for new listings that pass the pre-filter. Every request is classified (ok / empty / rate-limited / **blocked** by Cloudflare, Anubis, Vercel, a captcha or a login redirect / HTTP error / timeout / format changed); changes go to the ops chat and failing sources back off. **Bot protection is never bypassed**: sites that block plain requests are covered through their e-mail alerts.

## AI

With `AI_PROVIDER=codex` every listing that passes the pre-filter is read by `gpt-6-luna` (medium effort) through the **Codex CLI on your ChatGPT subscription**, with no API key. One call per listing reads the description and up to 3 photos and returns a verdict, a fit score, the monthly cost read from the text, deposit and commission, move-in date, floor, lift, balcony, parking, cellar, bathtub, pets, permanent residence, minimum lease, pros, cons, warnings and a Czech message draft.

- Listings judged `no` are not sent; `/rejected` shows them with reasons.
- Your 👍/👎 on alerts are shown to the AI as calibration examples for later listings, unless you mark a rating on the dashboard as one the AI shouldn't learn from (rejected for a reason other than taste).
- If the AI is unavailable (subscription limit, expired login, errors), alerts go out without AI and the ops chat is told once.

The bot has **its own Codex login** in `data/codex`, separate from yours:

```sh
CODEX_HOME="$PWD/data/codex" codex login --device-auth
```

Each call runs `codex exec` in an empty temporary folder with a read-only sandbox, no saved session, your Codex config ignored and no bot secrets in its environment. Listing text is passed as untrusted data.

To check the AI against your own judgement: label a sample of listings on the dashboard (**Hodnocení AI**), then `npm run eval [-- --model … --effort …]` re-judges them with the current prompt and shows where it disagrees with you. `npm run judge -- [listing id]` judges one stored listing and prints the alert.

## Telegram

| Command | What it does |
|---|---|
| `/status` | Health of each source, runs in the last 24 h, AI usage |
| `/new` | Alerts from the last 24 h |
| `/profile` | What the bot is looking for |
| `/sources` | Source health with a dashboard link |
| `/rejected` | The last 10 listings the AI turned down, with reasons |
| `/pause` / `/resume` | Stop or continue polling |
| `/help` | List the commands |

Alert buttons: open the listing, map, ✉️ message draft, 💬 SMS, WhatsApp, 📧 e-mail, 👍 / 👎, 📋 dashboard detail.

## Dashboard

Port 8787, published only on the address in `DASHBOARD_BIND` (`.env`, e.g. your Tailscale address), never on the public interface. `PUBLIC_URL` is the address your phone opens.

- **Nabídky:** all stored listings with filters, search and sorting by score or price. **Poslané** is your inbox of alerts not yet marked; **Zajímavé**, **Kontaktované**, **Prohlídky** (by date) and **Nezajímavé** follow your own markers; then pending, rejected, duplicates…
- **Detail:** photo gallery, costs, price history, AI result, message draft, other copies, SMS / WhatsApp links, and **Můj stav**: interesting / not interesting (the same 👍/👎; a switch decides whether the AI learns from it), "I contacted them", and the viewing date with a note
- **Mapa:** sent and pending listings of the last 30 days
- **Zdroje:** source health, recent runs and AI usage
- **Hodnocení AI:** blind labelling for the AI check above

## E-mail

With `GMAIL_USER` and `GMAIL_APP_PASSWORD` (a Gmail app password; needs 2-step verification) the bot reads the dedicated inbox every few minutes over IMAP. Mail is left unread and in place.

- **Alert e-mails** from known portals and watchdogs (sender verified by Gmail's DKIM/DMARC check): listing links are extracted, links to listings the bot already has are skipped, and the rest become listings (completed from the listing page when it is readable, otherwise from the e-mail text) and go through the same AI judging.
- **Other mail** (landlord replies) is forwarded to the main chat with a ↩️ reply button; portal notices without listings go to the ops chat.
- **Sending** happens from your phone: the 📧 button opens your mail app with the draft filled in.

Useful alerts to subscribe the inbox to: Realitní pes and Realitify watchdogs (they cover portals the bot can't read directly), the portals' own saved searches, and local agencies' watchdogs.

## Facebook

Public groups listed under `facebook.groups` are read through Apify (`APIFY_TOKEN`). Each run asks only for posts newer than the previous run and may spend at most a day's share of what is left of the month's budget, `FACEBOOK_MONTHLY_BUDGET_USD` (default 4.5 USD; the free plan includes 5 USD). When the budget is used up, the source pauses until the next billing cycle. Private groups can't be read. At about $0.007 per post, the free plan covers roughly 20 posts a day, so pick the groups with `npm run fb-survey`.

## Self-fix

When a source's format changes (or it keeps failing or returning nothing), the bot writes an incident to `data/incidents/`. A host-side helper (`ops/fix-agent/`, systemd user units) then:

1. creates a git worktree on branch `fix/<incident>` and asks Claude Code to repair the parser, with limited tools, no MCP servers, no pushes or commits, and at most a few live requests through the project's own polite client;
2. runs `npm run check` and commits the change on the fix branch;
3. sends the summary to the ops chat with **📄 Diff**, **✅ Nasadit** and **✖️ Zahodit**. *Nasadit* merges the branch into the deployed branch and rebuilds the container. Nothing is pushed.

Install or remove the units with `ops/fix-agent/install.sh [--uninstall]`. Logs: `journalctl --user -u hlidac-pronajmu-fix`. Read the diff before tapping *Nasadit*: the fix agent works from portal content, which is untrusted.

## Development

```sh
npm install
npm test                      # parser tests on saved real portal responses (contacts replaced), pipeline, AI, dashboard
npm run check                 # typecheck + lint + tests
npm run dry -- sreality       # one live fetch printed to the console (no DB, no alerts)
npm run raw -- <url>          # save one page from a known portal to tmp/raw/
npm run regroup [-- --apply]  # re-match stored listings with the current duplicate rules (report; --apply saves)
npm start                     # run locally (Node 24 runs the TypeScript directly)
```

Layout:
- `src/sources/`: one collector per source
- `src/pipeline/`: pre-filter, ingest, duplicates, AI step, rechecks, price drops, alert context
- `src/ai/`: AI prompt, result schema, Codex provider
- `src/geo/`: timetables, travel times, nearest stops, address lookup
- `src/health/`: run outcomes, alerts, incidents
- `src/notify/`: Telegram
- `src/web/`: dashboard
- `src/db/`: SQLite through `node:sqlite`
- `src/cli/`: one-off tools (backlog, eval, fb-survey, dry run)
- `ops/fix-agent/`: host-side self-fix helper

## Personal use

This is meant for one person or household looking for a flat. It reads public pages and APIs of the portals at a low rate, one request at a time with random pauses, and never works around bot protection. Some portals don't allow automated access in their terms or robots.txt: check them, keep the intervals, and don't run it as a service for others or for commercial scraping.

Listings without GPS are located from their street or neighbourhood through OpenStreetMap's public Nominatim service (at most 1 request a second, cached; only the street, neighbourhood and town text is sent).

## License

[GNU Affero General Public License v3.0](LICENSE). You may use, change and share it, also commercially, but if you run a changed version for others (for example as a service), you must publish your changes under the same license.

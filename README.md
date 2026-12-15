# israel-rail-mcp

An [MCP](https://modelcontextprotocol.io) server that gives Claude Israel Railways train times. It
runs on a Cloudflare Worker on the free plan, and you add it to Claude as a custom connector, so it
works from the Claude mobile app with nothing running on your phone.

Ask things like *"when's the next train from Savidor to Haifa?"*, *"I need to be in Be'er Sheva
by 9 tomorrow"* or *"מתי הרכבת האחרונה מירושלים לתל אביב ביום שישי?"*.

It calls the Israel Railways timetable API directly. It's an unofficial project, not affiliated
with Israel Railways or with [Better Rail](https://github.com/better-rail/app), which the station
list and parts of the search logic come from (see [Credits](#credits)).

## Features

- **Train search:** departures between two stations, or the trains that get you there by a given
  time. Each option lists its times, transfers, platforms, train numbers and how full the train is
  expected to be.
- **Live delays:** a running train shows how late it is and its adjusted times.
- **Service notices:** Israel Railways' messages about the trains shown, such as station entrances
  or works.
- **Train stops:** every stop of one train, marking where to board and where to get off.

## Tools

| Tool | Arguments | What it returns |
| --- | --- | --- |
| `search_trains` | `from`, `to`, and optionally `date`, `time`, `arrive_by`, `limit`, `language` | Trip options, starting now by default (Israel time) |
| `train_stops` | `from`, `to`, `train_number`, and optionally `date`, `language` | The train's whole run with times and platforms |
| `find_station` | `query` | Matching stations and their ids |

Stations can be names or ids. Dates are `YYYY-MM-DD`, `today` or `tomorrow`, times are `HH:MM`.

## Requirements

- A [Cloudflare](https://dash.cloudflare.com/sign-up) account. The free plan is enough and needs no
  card.
- Node.js 20 or newer (`nvm use` picks the version in `.nvmrc`).
- An Israel Railways API subscription key (see [Getting it running](#2-set-up-your-local-settings)).

## Getting it running

### 1. Get the code

```sh
git clone https://github.com/benC1232/israel-rail-mcp.git
cd israel-rail-mcp
npm install
```

### 2. Set up your local settings

```sh
cp .dev.vars.example .dev.vars
```

| Setting | What to put |
| --- | --- |
| `MCP_TOKEN` | Any string for local testing. `dev-token` is fine. |
| `RAIL_API_KEY` | The Israel Railways API subscription key. rail.co.il's website uses a public key that's embedded in its frontend: open rail.co.il, search for a train, and copy the `Ocp-Apim-Subscription-Key` header of a request to `rail-api.rail.co.il` from your browser's dev tools. |

`.dev.vars` is ignored by git. Never commit it.

### 3. Try it locally

```sh
npm run dev
```

Then, in another terminal:

```sh
curl -s localhost:8787/mcp/dev-token -H 'Content-Type: application/json' -d \
  '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_trains","arguments":{"from":"Savidor","to":"Hof HaKarmel"}}}'
```

### 4. Deploy

```sh
./deploy.sh
```

The script checks your Node version, runs the typecheck and tests, logs you in to Cloudflare if
needed and deploys. The first time, it also creates the token and sets both secrets, taking
`RAIL_API_KEY` from `.dev.vars` or asking for it. Every run prints your connector URL and tests
the live Worker, including whether Israel Railways blocks it (see
[below](#if-israel-railways-blocks-the-worker)).

Cloudflare can't show a secret back, so the script keeps the token it creates in `.mcp-token`,
which git ignores. Use `./deploy.sh --new-token` to replace the token, or if you set it some
other way and this machine doesn't have it.

To do it by hand instead:

```sh
npx wrangler login
openssl rand -hex 24              # your token: copy it, you'll need it for the URL
npx wrangler secret put MCP_TOKEN
npx wrangler secret put RAIL_API_KEY
npx wrangler deploy
```

### 5. Add it to Claude

On claude.ai, go to **Settings → Connectors → Add custom connector** and paste:

```
https://israel-rail-mcp.<your-subdomain>.workers.dev/mcp/<your-token>
```

Connectors you add on the web also show up in the Claude mobile and desktop apps.

## How it works

![From Claude to the Worker's MCP methods and tools, and on to the Israel Railways API](docs/architecture.svg)

The diagram's source is [`docs/architecture.puml`](docs/architecture.puml). After editing it,
render it again with `npm run diagram`. This needs [PlantUML](https://plantuml.com) and gives the
SVG a white background, which PlantUML's own SVG output leaves out.

- **MCP over plain HTTP:** each request is a `POST /mcp/<token>` with a JSON-RPC message (or a
  batch) and gets a JSON reply. There are no sessions, no event stream and no storage, so it fits
  the free plan. Any other path gets a 404.
- **One request per search, usually:** Israel Railways' API returns the whole day whatever hour
  you ask for, but it caches answers by hour, and a search it hasn't cached takes 7–13 seconds. So
  the server asks for 12:00, which is cached far more often, and picks out the trains after your
  time itself. Hours before 04:00 are sent as asked because they also cover the night before.
- **After the last train:** asking for 12:00 gets the whole day, but never the trains after
  midnight. So if no train is left after your time, the server asks again with your real time,
  and that answer adds the next day's first trains.
- **Timeouts:** each search gets 25 seconds, and an attempt that takes over 15 seconds or fails
  with a server error is retried once.
- **Delays** come from each train's `etaDiffTimes` (or the older `trainPosition`). When the
  boarding station isn't listed, the closest station before it on the run is used, then the
  closest one after it.
- **Refusals:** rail.co.il sits behind Cloudflare's firewall, which answers some requests with an
  HTML page instead of JSON. The server sends a User-Agent so it isn't treated as a bot, and if it
  still gets HTML back, the tool says "Israel Railways refused the request (geo-block)" instead of
  failing with a parse error.

To watch it live, run `npx wrangler tail`. Each tool call is logged with how long it took, and
each request to rail.co.il with its status and the Cloudflare data center it went through
(`railColo`).

### If Israel Railways blocks the Worker

Claude calls connectors from Anthropic's servers in the US, so by default the Worker runs in a US
data center, and rail.co.il may refuse requests from outside Israel. If the tool reports a
geo-block, add a placement hint to `wrangler.jsonc` so the Worker runs near Israel, and deploy
again. Placement hints are free on every plan.

```jsonc
"placement": { "region": "aws:il-central-1" }
```

## Development

```sh
npm run typecheck
npm test
```

GitHub Actions runs both on every push to `main` and every pull request, along with a dry-run
build.

## Security

- **The token in the URL is the only login.** Anyone with the connector URL can use your Worker,
  so treat it like a password. If it leaks, set a new one with `npx wrangler secret put MCP_TOKEN`
  and update the connector.
- **What the token protects.** The server holds no private data, so the token is there to keep
  strangers off your Worker: they could use up the free plan's daily requests, or flood rail.co.il
  under your subscription key and User-Agent and get it blocked. Every other path returns 404, so
  the Worker looks empty to scanners.
- **It only reads.** The server looks up timetables and keeps nothing between requests.

## Credits

- The station list (`src/stations.json`) and the search logic described above (asking for 12:00,
  asking again after the last train, the timeouts and reading delays from `etaDiffTimes`) are
  adapted from [better-rail/app](https://github.com/better-rail/app) by the Better Rail
  contributors, under AGPL-3.0. This project doesn't use Better Rail's servers.
- Timetables and live data come from Israel Railways.

## License

[AGPL-3.0](LICENSE), because it's derived from Better Rail. If you run a modified version for
other people, you have to offer them its source code.

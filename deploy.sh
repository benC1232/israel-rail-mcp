#!/usr/bin/env bash
# Deploys israel-rail-mcp to Cloudflare Workers: checks, Cloudflare login, deploy, missing
# secrets, then a smoke test of the live Worker.
#
#   ./deploy.sh               deploy; sets MCP_TOKEN and RAIL_API_KEY only if they're missing
#   ./deploy.sh --new-token   also replace MCP_TOKEN with a fresh one (you must update the connector)
#
# A token this script creates is kept in .mcp-token (gitignored), so every run can print your
# connector URL and test the tools. MCP_TOKEN=<token> ./deploy.sh uses that token instead.
set -euo pipefail
cd "$(dirname "$0")"

new_token=false
for arg in "$@"; do
  case "$arg" in
    --new-token) new_token=true ;;
    -h | --help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg (see --help)" >&2; exit 1 ;;
  esac
done

step() { printf '\n==> %s\n' "$*"; }

# The minimum Node version is package.json's "engines". If the default node is older, use nvm's .nvmrc version.
min_node=$(grep -oE '"node": *">=[0-9]+' package.json | grep -oE '[0-9]+$')
node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }
if [ "$(node_major)" -lt "$min_node" ] && [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
  # shellcheck disable=SC1091
  . "${NVM_DIR:-$HOME/.nvm}/nvm.sh"
  nvm use >/dev/null
fi
if [ "$(node_major)" -lt "$min_node" ]; then
  echo "Node $min_node or newer is needed (found $(node -v 2>/dev/null || echo none))." >&2
  exit 1
fi

step "Typecheck and tests"
[ -d node_modules ] || npm ci
npm run -s typecheck
if ! test_out=$(npm test 2>&1); then echo "$test_out"; exit 1; fi
echo "tests passed"

step "Cloudflare login"
if npx wrangler whoami 2>&1 | grep -qi "not authenticated"; then
  npx wrangler login
else
  echo "already logged in"
fi

step "Deploy"
out=$(npx wrangler deploy 2>&1 | tee /dev/stderr)
url=$(grep -oE 'https://[A-Za-z0-9.-]+\.workers\.dev' <<<"$out" | head -1 || true)
if [ -z "$url" ]; then
  echo "Couldn't find the workers.dev URL in Wrangler's output."
fi

step "Secrets"
# Set after the deploy, so the Worker exists. Until MCP_TOKEN is set, every path returns 404.
# Names only.
secrets=$(npx wrangler secret list --format json 2>/dev/null || echo "[]")
has_secret() { grep -q "\"name\": *\"$1\"" <<<"$secrets"; }

# Cloudflare can't show a secret back, so the token this script sets is also kept here (gitignored).
token_file=.mcp-token
token="${MCP_TOKEN:-$(cat "$token_file" 2>/dev/null || true)}"
if $new_token || ! has_secret MCP_TOKEN; then
  token=$(openssl rand -hex 24)
  (umask 077 && printf '%s\n' "$token" >"$token_file")
  printf '%s' "$token" | npx wrangler secret put MCP_TOKEN
  echo "new token saved to $token_file"
  created_token=true
elif [ -n "$token" ]; then
  echo "MCP_TOKEN is set (token from ${MCP_TOKEN:+MCP_TOKEN}${MCP_TOKEN:-$token_file})"
else
  echo "MCP_TOKEN is set, but this machine doesn't have it (no $token_file)."
  echo "Run ./deploy.sh --new-token to make a new one you can see."
fi

if has_secret RAIL_API_KEY; then
  echo "RAIL_API_KEY is set"
else
  dev_var() { sed -n "s/^$1=//p" "$2" 2>/dev/null | tail -1; }
  key=$(dev_var RAIL_API_KEY .dev.vars)
  if [ -n "$key" ] && [ "$key" != "$(dev_var RAIL_API_KEY .dev.vars.example)" ]; then
    echo "using RAIL_API_KEY from .dev.vars"
  else
    read -rsp "Israel Railways API subscription key (RAIL_API_KEY): " key
    echo
  fi
  [ -n "$key" ] || { echo "RAIL_API_KEY is required." >&2; exit 1; }
  printf '%s' "$key" | npx wrangler secret put RAIL_API_KEY
fi

if [ -z "$url" ]; then
  echo "Skipping the smoke test (no URL)."
  exit 0
fi

if [ -n "$token" ]; then
  step "Your connector URL (keep it private: the token is its only protection)"
  echo "$url/mcp/$token"
  if [ "${created_token:-false}" = true ]; then
    echo "New token: add this URL at claude.ai → Settings → Connectors → Add custom connector"
    echo "(or update your existing connector)."
  fi
fi

step "Smoke test"
# A new workers.dev address can take a minute to come up.
status=000
for _ in $(seq 12); do
  status=$(curl -s -m 10 -o /dev/null -w '%{http_code}' -X POST "$url/" || true)
  [ "$status" != 000 ] && break
  sleep 5
done
if [ "$status" = 000 ]; then
  echo "Couldn't reach $url yet. Run ./deploy.sh again in a minute." >&2
  exit 1
fi
echo "wrong path → HTTP $status (expect 404)"

if [ -z "$token" ]; then
  echo "Skipping the tool test: this machine doesn't have the token (see above)."
  exit 0
fi

headers=$(mktemp)
trap 'rm -f "$headers"' EXIT
# A secret that was just changed takes a few seconds to reach the Worker; until then it answers 404.
for _ in $(seq 7); do
  reply=$(curl -s -m 60 -D "$headers" "$url/mcp/$token" -H 'Content-Type: application/json' -d \
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_trains","arguments":{"from":"3700","to":"2300","limit":2}}}' || true)
  [ "$reply" = "Not found" ] || break
  sleep 5
done
placement=$(grep -i '^cf-placement:' "$headers" | tr -d '\r' || true)
echo "${placement:-cf-placement: (none)}"
if grep -q 'geo-block' <<<"$reply"; then
  echo "Israel Railways refused the Worker (geo-block). Add this to wrangler.jsonc and run ./deploy.sh again:"
  echo '  "placement": { "region": "aws:il-central-1" }'
  exit 1
elif grep -q '"isError":true' <<<"$reply" || ! grep -q '"result"' <<<"$reply"; then
  echo "search_trains failed: ${reply:-no reply}" >&2
  exit 1
fi
echo "search_trains works: Savidor → Hof HaKarmel returned trains"

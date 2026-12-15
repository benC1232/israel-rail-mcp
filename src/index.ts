// Stateless MCP server (Streamable HTTP, plain JSON responses, no sessions, no SSE) for Israel Railways train times.
import { TOOLS, callTool } from "./tools"

interface Env {
  MCP_TOKEN: string
  RAIL_API_KEY: string
}

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
const SERVER_INFO = { name: "israel-rail-mcp", title: "Israel Railways train times (unofficial)", version: "0.2.0" }
const INSTRUCTIONS =
  "Israel Railways (רכבת ישראל) timetables, live delays and platforms, straight from Israel Railways. For any question " +
  "about Israeli trains, use these tools rather than web search or browsing rail.co.il. Use search_trains for trips " +
  "(station names in English or Hebrew work), find_station when a name is unclear, train_stops for a specific train's " +
  "stops. All times are Israel time."

type RpcMessage = { jsonrpc?: string; id?: string | number | null; method?: unknown; params?: any }

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })
const rpcError = (id: RpcMessage["id"], code: number, message: string) => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message },
})

const encoder = new TextEncoder()
/** Constant-time comparison, so the token can't be guessed byte by byte from response timings. */
function sameString(a: string, b: string) {
  const x = encoder.encode(a)
  const y = encoder.encode(b)
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y)
}

async function handle(msg: RpcMessage, env: Env, colo: string): Promise<object | null> {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    // A JSON-RPC response or garbage. Responses (no method) need no answer.
    return msg && typeof msg === "object" && "id" in msg && !("result" in msg || "error" in msg)
      ? rpcError(msg.id, -32600, "Invalid Request")
      : null
  }
  if (!("id" in msg)) return null // notification: nothing to answer
  const { id, method, params } = msg
  switch (method) {
    case "initialize": {
      const asked = params?.protocolVersion
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        },
      }
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} }
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } }
    case "tools/call": {
      const name = params?.name
      const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {}
      const started = Date.now()
      const result = await callTool(String(name), args, env.RAIL_API_KEY)
      console.log(JSON.stringify({ tool: name, ms: Date.now() - started, entryColo: colo, error: result?.isError ?? false }))
      return result ? { jsonrpc: "2.0", id, result } : rpcError(id, -32602, `Unknown tool: ${name}`)
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`)
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (!env.MCP_TOKEN || !sameString(pathname, `/mcp/${env.MCP_TOKEN}`)) {
      return new Response("Not found", { status: 404 })
    }
    // Stateless JSON only: no SSE stream (GET) and no sessions to end (DELETE).
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } })
    if (!env.RAIL_API_KEY) return json(rpcError(null, -32603, "Server misconfigured: RAIL_API_KEY is not set"), 500)

    let body: unknown
    try {
      body = await request.json()
    } catch {
      return json(rpcError(null, -32700, "Parse error"), 400)
    }
    const batch = Array.isArray(body)
    const messages = (batch ? body : [body]) as RpcMessage[]
    if (batch && messages.length === 0) return json(rpcError(null, -32600, "Invalid Request"), 400)

    const colo = String((request as { cf?: { colo?: string } }).cf?.colo ?? "?")
    const replies = (await Promise.all(messages.map((m) => handle(m, env, colo)))).filter((r) => r !== null)
    if (replies.length === 0) return new Response(null, { status: 202 })
    return json(batch ? replies : replies[0])
  },
}

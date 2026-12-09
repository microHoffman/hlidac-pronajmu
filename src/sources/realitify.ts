import { z } from "zod";
import { normalizeDisposition } from "../domain/disposition.ts";
import { emptyListing, type Listing } from "../domain/listing.ts";
import { SourceError, type HttpClient } from "../http/client.ts";
import { splitAddress } from "./realingo.ts";
import { parseOrThrow, type Source, type SourceContext, portalConfig } from "./types.ts";

// Public, read-only MCP connector (JSON-RPC over streamable HTTP, no auth). It lists what its
// catalog first saw from several portals (Sreality, Bezrealitky, UlovDomov, Realingo, ...).
// The server is stateless and returns no Mcp-Session-Id; HttpClient does not expose response
// headers, so a server that starts requiring a session would fail the call and show up in health.
export const ENDPOINT = "https://mcp.realitify.cz/mcp";
const PROTOCOL_VERSION = "2025-06-18";
const HEADERS = { Accept: "application/json, text/event-stream", "MCP-Protocol-Version": PROTOCOL_VERSION };

// `locality` (profile portals.realitify) is a text match on the listing's locality ("Jihomoravský kraj" only matches
// the few listings that spell the region out), so the city name is the useful filter. Max limit is 20, newest first.
export const newListingsArgs = (locality: string) => ({ locality, offer_type: "pronajem", since_hours: 24, limit: 20, estate_scope: "apartment" });

const RpcResponse = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.number(), z.string()]).nullish(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).passthrough().optional(),
});

/** A response body is either one JSON-RPC message or an SSE stream of them. */
export function parseRpcBody(body: string, id: number): unknown {
  const text = body.trim();
  const messages: unknown[] = [];
  const parse = (s: string) => {
    try {
      messages.push(JSON.parse(s));
    } catch {
      throw new SourceError("schema_changed", "Realitify MCP returned a body that is not JSON-RPC", { sample: body.slice(0, 2000) });
    }
  };
  if (text.startsWith("{") || text.startsWith("[")) {
    parse(text);
  } else {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data) parse(data);
    }
  }
  const all = messages.flatMap((m) => (Array.isArray(m) ? m : [m]));
  const msg = all.find((m) => (m as { id?: unknown } | null)?.id === id);
  if (!msg) throw new SourceError("schema_changed", `Realitify MCP returned no response for request ${id}`, { sample: body.slice(0, 2000) });
  const r = parseOrThrow(RpcResponse, msg, "Realitify MCP response");
  if (r.error) {
    // -32601 method not found / -32602 invalid params: the server's API changed.
    const outcome = r.error.code === -32601 || r.error.code === -32602 ? "schema_changed" : "http_error";
    throw new SourceError(outcome, `Realitify MCP error ${r.error.code}: ${r.error.message}`, { sample: body.slice(0, 2000) });
  }
  return r.result;
}

/** The MCP server is slow: a working new_listings call can take well over 20 s, which made the source flap. */
const TIMEOUT_MS = 60_000;

class McpSession {
  private nextId = 1;
  private readonly http: HttpClient;
  constructor(http: HttpClient) {
    this.http = http;
  }
  async request(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    const body = await this.http.text(ENDPOINT, { method: "POST", json: { jsonrpc: "2.0", id, method, params }, headers: HEADERS, timeoutMs: TIMEOUT_MS });
    return parseRpcBody(body, id);
  }
  async notify(method: string): Promise<void> {
    await this.http.text(ENDPOINT, { method: "POST", json: { jsonrpc: "2.0", method }, headers: HEADERS, timeoutMs: TIMEOUT_MS });
  }
}

const InitResult = z.object({ protocolVersion: z.string(), serverInfo: z.object({ name: z.string() }).passthrough() }).passthrough();

const ToolsList = z.object({
  tools: z.array(z.object({ name: z.string(), inputSchema: z.object({ properties: z.record(z.string(), z.unknown()).optional() }).passthrough() }).passthrough()),
});

const ToolResult = z
  .object({
    isError: z.boolean().nullish(),
    structuredContent: z.unknown().optional(),
    content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()).optional(),
  })
  .passthrough();

/** tools/list once per client: the argument names we send must still exist. */
const checkedClients = new WeakSet<HttpClient>();

async function open(http: HttpClient): Promise<McpSession> {
  const s = new McpSession(http);
  parseOrThrow(
    InitResult,
    await s.request("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "hlidac-pronajmu", version: "0.1.0" } }),
    "Realitify MCP initialize",
  );
  await s.notify("notifications/initialized");
  if (!checkedClients.has(http)) {
    const tools = parseOrThrow(ToolsList, await s.request("tools/list", {}), "Realitify MCP tools/list").tools;
    for (const [name, args] of [
      ["new_listings", Object.keys(newListingsArgs(""))],
      ["get_listing", ["listing_id"]],
    ] as const) {
      const tool = tools.find((t) => t.name === name);
      const missing = args.filter((a) => !(a in (tool?.inputSchema.properties ?? {})));
      if (!tool || missing.length) {
        throw new SourceError("schema_changed", `Realitify MCP tool ${name} ${tool ? `lacks arguments ${missing.join(", ")}` : "is gone"}`);
      }
    }
    checkedClients.add(http);
  }
  return s;
}

/**
 * The server reports an empty result as a tool error ("No active listings for 'Brno'. Try one of: Brno ...")
 * instead of `items: []`. It is only an empty window when our locality is among the suggested ones;
 * an unknown locality stays schema_changed.
 */
export function isEmptyWindow(text: string | undefined, locality: unknown): boolean {
  const m = /^No active listings for '([^']*)'\.(.*)$/s.exec(text?.trim() ?? "");
  if (!m || typeof locality !== "string" || m[1] !== locality) return false;
  const suggested = [...m[2]!.matchAll(/Try one of:\s*([^.]*?)(?=\s*Try one of:|\.|$)/g)].flatMap((s) => s[1]!.split(",").map((x) => x.trim()));
  return suggested.includes(locality);
}

async function callTool(s: McpSession, name: string, args: Record<string, unknown>): Promise<unknown> {
  const r = parseOrThrow(ToolResult, await s.request("tools/call", { name, arguments: args }), `Realitify MCP ${name}`);
  const text = r.content?.find((c) => c.type === "text")?.text;
  if (r.isError && isEmptyWindow(text, args.locality)) return { items: [] };
  if (r.isError) throw new SourceError("schema_changed", `Realitify MCP ${name} failed: ${(text ?? "").slice(0, 500)}`);
  if (r.structuredContent !== undefined) return r.structuredContent;
  if (text === undefined) throw new SourceError("schema_changed", `Realitify MCP ${name} returned no content`);
  try {
    return JSON.parse(text);
  } catch {
    throw new SourceError("schema_changed", `Realitify MCP ${name} returned non-JSON text`, { sample: text.slice(0, 2000) });
  }
}

const Item = z
  .object({
    id: z.union([z.number(), z.string()]).nullish(),
    listing_key: z.string(),
    title: z.string().nullish(),
    price_czk: z.number().nullish(),
    disposition: z.string().nullish(),
    area_m2: z.number().nullish(),
    locality: z.string().nullish(),
    floor: z.number().nullish(),
    first_seen: z.string().nullish(),
    portal: z.string().nullish(),
    image_url: z.string().nullish(),
    source_url: z.string(),
    realitify_url: z.string().nullish(),
    description: z.string().nullish(),
  })
  .passthrough();

const NewListings = z.object({ items: z.array(Item) }).passthrough();

export function mapItem(r: z.infer<typeof Item>): Listing {
  // listing_key is Realitify's stable id (the URL where it first saw the listing).
  const l = emptyListing("realitify", r.listing_key);
  l.url = r.source_url;
  l.title = r.title ?? "";
  l.disposition = r.disposition ? normalizeDisposition(r.disposition) : null;
  l.areaM2 = r.area_m2 ?? null;
  l.rentCzk = r.price_czk ?? null;
  l.address = r.locality?.replace(/,\s*Jihomoravský kraj$/i, "") || null;
  if (l.address) Object.assign(l, splitAddress(l.address));
  l.floor = r.floor ?? null;
  l.images = r.image_url ? [r.image_url] : [];
  // When Realitify first saw it; close to, but not exactly, the portal's publication time.
  l.postedAt = r.first_seen ?? null;
  l.description = r.description ?? null;
  l.raw = r;
  return l;
}

/** get_listing adds the start of the description (cut off with "…"). */
export function mergeDetail(base: Listing, data: unknown): Listing {
  const d = parseOrThrow(Item, data, "Realitify get_listing");
  const l: Listing = { ...base, raw: { list: base.raw, detail: d } };
  if (d.description) l.description = d.description;
  if (d.price_czk != null) l.rentCzk = d.price_czk;
  if (d.area_m2 != null) l.areaM2 = d.area_m2;
  if (d.floor != null) l.floor = d.floor;
  return l;
}

export const realitify: Source = {
  id: "realitify",
  label: "Realitify",
  schedule: { day: [27, 33], night: [55, 65] },
  async fetchLatest(ctx: SourceContext) {
    const s = await open(ctx.http);
    const data = parseOrThrow(NewListings, await callTool(s, "new_listings", newListingsArgs(portalConfig(ctx, "realitify").locality)), "Realitify new_listings");
    return data.items.map(mapItem);
  },
  async fetchDetail(listing, ctx) {
    const s = await open(ctx.http);
    return mergeDetail(listing, await callTool(s, "get_listing", { listing_id: listing.sourceId }));
  },
};

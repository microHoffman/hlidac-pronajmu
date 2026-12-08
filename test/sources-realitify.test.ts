import { describe, expect, it } from "vitest";
import * as rf from "../src/sources/realitify.ts";
import type { HttpClient } from "../src/http/client.ts";
import { fixture, log, testProfile } from "./helpers.ts";

interface Rpc {
  jsonrpc: string;
  id?: number;
  method: string;
  params?: { name?: string; arguments?: Record<string, unknown> };
}

type Handler = (req: Rpc) => unknown;

const defaults: Record<string, Handler> = {
  initialize: () => fixture("realitify/initialize.json"),
  "tools/list": () => fixture("realitify/tools_list.json"),
  "tools/call": (req) => fixture(req.params?.name === "get_listing" ? "realitify/get_listing.json" : "realitify/new_listings.json"),
};

/** Answers like the real server, echoing the request id; `sse` wraps answers in an event stream. */
function fakeMcp(opts: { sse?: boolean; handlers?: Record<string, Handler> } = {}, calls: Rpc[] = []): HttpClient {
  const handlers = { ...defaults, ...opts.handlers };
  return {
    async text(url, o) {
      expect(url).toBe(rf.ENDPOINT);
      expect(o?.headers?.Accept).toContain("text/event-stream");
      const req = o?.json as Rpc;
      calls.push(req);
      if (req.id === undefined) return ""; // notification: 202 Accepted, empty body
      const handler = handlers[req.method];
      if (!handler) throw new Error(`no fake for ${req.method}`);
      const msg = { ...(handler(req) as object), id: req.id };
      return opts.sse ? `event: message\ndata: ${JSON.stringify(msg)}\n\n` : JSON.stringify(msg);
    },
    async json() {
      throw new Error("MCP goes through text()");
    },
  };
}

const ctx = (http: HttpClient) => ({ http, profile: testProfile(), log });

describe("realitify", () => {
  it("does the MCP handshake and maps new_listings", async () => {
    const calls: Rpc[] = [];
    const list = await rf.realitify.fetchLatest(ctx(fakeMcp({}, calls)));
    expect(calls.map((c) => c.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
    expect(calls[3]!.params).toEqual({ name: "new_listings", arguments: rf.newListingsArgs("Brno") });
    expect(rf.newListingsArgs("Brno")).toMatchObject({ locality: "Brno", offer_type: "pronajem" });

    expect(list.length).toBe(6);
    const l = list[0]!;
    expect(l).toMatchObject({
      source: "realitify",
      sourceId: "url:bezrealitky.cz/nemovitosti-byty-domy/913609-nabidka-pronajem-bytu-starobrnenska-brno",
      url: "https://www.bezrealitky.cz/nemovitosti-byty-domy/913609-nabidka-pronajem-bytu-starobrnenska-brno",
      title: "Pronájem bytu 1+1 44 m², Starobrněnská, Brno",
      disposition: "1+1",
      areaM2: 44,
      rentCzk: 16267,
      address: "Starobrněnská, Brno - Město Brno",
      city: "Brno",
      district: null,
      postedAt: "2026-12-07T10:26:54.959190+00:00",
    });
    expect(l.images).toHaveLength(1);
    // The original portal URL is kept even when Realitify first saw the listing elsewhere.
    const merged = list[1]!;
    expect(merged.url).toBe("https://www.sreality.cz/detail/pronajem/byt/1+1/brno-cerna-pole-babickova/4273102924");
    expect(merged).toMatchObject({ city: "Brno", district: "Černá Pole" });
  });

  it("lists tools once per client and reads SSE responses", async () => {
    const calls: Rpc[] = [];
    const http = fakeMcp({ sse: true }, calls);
    await rf.realitify.fetchLatest(ctx(http));
    const list = await rf.realitify.fetchLatest(ctx(http));
    expect(list.length).toBe(6);
    expect(calls.filter((c) => c.method === "tools/list")).toHaveLength(1);
    expect(calls.filter((c) => c.method === "initialize")).toHaveLength(2);
  });

  it("falls back to the text content when there is no structuredContent", async () => {
    const http = fakeMcp({
      handlers: {
        "tools/call": () => {
          const r = fixture("realitify/new_listings.json") as { result: Record<string, unknown> };
          delete r.result.structuredContent;
          return r;
        },
      },
    });
    expect((await rf.realitify.fetchLatest(ctx(http))).length).toBe(6);
  });

  it("merges get_listing", async () => {
    const http = fakeMcp();
    const list = await rf.realitify.fetchLatest(ctx(http));
    const d = await rf.realitify.fetchDetail!(list[3]!, ctx(http));
    expect(d.description).toMatch(/^Najděte bydlení bezkontaktně/);
    expect(d.rentCzk).toBe(20500);
  });

  it("returns [] for an empty window", async () => {
    const http = fakeMcp({
      handlers: { "tools/call": () => ({ jsonrpc: "2.0", result: { content: [], structuredContent: { count: 0, total: 0, items: [] }, isError: false } }) },
    });
    expect(await rf.realitify.fetchLatest(ctx(http))).toEqual([]);
  });

  it("returns [] when the server reports an empty window as a tool error", async () => {
    const http = fakeMcp({ handlers: { "tools/call": () => fixture("realitify/new_listings_empty.json") } });
    expect(await rf.realitify.fetchLatest(ctx(http))).toEqual([]);
    expect(rf.isEmptyWindow("No active listings for 'Brno'. Try one of: Brno-sever, Brno. Or drop disposition.", "Brno")).toBe(true);
    // Our locality is no longer among the known ones: that is a real change.
    expect(rf.isEmptyWindow("No active listings for 'Brno'. Try one of: Brno-město. Or drop disposition.", "Brno")).toBe(false);
    const unknown = () => ({ jsonrpc: "2.0", result: { content: [{ type: "text", text: "No active listings for 'Brno'. Try one of: Brno-město." }], isError: true } });
    await expect(rf.realitify.fetchLatest(ctx(fakeMcp({ handlers: { "tools/call": unknown } })))).rejects.toMatchObject({ outcome: "schema_changed" });
  });

  it("throws schema_changed when the tool or its arguments change", async () => {
    const noArg = () => {
      const t = fixture("realitify/tools_list.json") as { result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> } };
      delete t.result.tools.find((x) => x.name === "new_listings")!.inputSchema.properties.since_hours;
      return t;
    };
    await expect(rf.realitify.fetchLatest(ctx(fakeMcp({ handlers: { "tools/list": noArg } })))).rejects.toMatchObject({
      outcome: "schema_changed",
      message: expect.stringContaining("since_hours"),
    });
    const toolError = () => ({ jsonrpc: "2.0", result: { content: [{ type: "text", text: "Unknown locality" }], isError: true } });
    await expect(rf.realitify.fetchLatest(ctx(fakeMcp({ handlers: { "tools/call": toolError } })))).rejects.toMatchObject({ outcome: "schema_changed" });
    const rpcError = () => ({ jsonrpc: "2.0", error: { code: -32602, message: "Invalid params" } });
    await expect(rf.realitify.fetchLatest(ctx(fakeMcp({ handlers: { "tools/call": rpcError } })))).rejects.toMatchObject({ outcome: "schema_changed" });
    const badItems = () => ({ jsonrpc: "2.0", result: { structuredContent: { items: [{ foo: 1 }] }, isError: false } });
    await expect(rf.realitify.fetchLatest(ctx(fakeMcp({ handlers: { "tools/call": badItems } })))).rejects.toMatchObject({ outcome: "schema_changed" });
  });

  it("parses SSE bodies with several events", () => {
    const body = `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":7,"result":{"ok":true}}\n\n`;
    expect(rf.parseRpcBody(body, 7)).toEqual({ ok: true });
    expect(() => rf.parseRpcBody(body, 8)).toThrow(/no response for request 8/);
  });
});

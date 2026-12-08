import { describe, expect, it } from "vitest";
import { classifyResponse } from "../src/http/classify.ts";

const html = (body: string, status = 200, url = "https://example.cz/search", headers: Record<string, string> = {}) => ({
  status,
  url,
  headers: new Headers({ "content-type": "text/html", ...headers }),
  body,
});

describe("classifyResponse", () => {
  it("accepts a normal page", () => {
    expect(classifyResponse(html("<html>" + "x".repeat(20000) + "</html>"), "https://example.cz/search").outcome).toBe("ok");
  });
  it("detects a Cloudflare challenge", () => {
    const r = classifyResponse(html("<title>Attention Required! | Cloudflare</title>", 403), "https://example.cz/search");
    expect(r).toMatchObject({ outcome: "blocked" });
    expect(r.detail).toContain("Cloudflare");
  });
  it("detects an Anubis wall", () => {
    expect(classifyResponse(html("<h1>Oh noes!</h1> Making sure you're not a bot", 200), "https://example.cz/search").outcome).toBe("blocked");
  });
  it("detects Vercel mitigation by header", () => {
    expect(classifyResponse(html("checkpoint", 429, undefined, { "x-vercel-mitigated": "challenge" }), "https://example.cz/search").outcome).toBe("rate_limited");
    expect(classifyResponse(html("<title>Vercel Security Checkpoint</title>", 403), "https://example.cz/search").outcome).toBe("blocked");
  });
  it("reads Retry-After on 429", () => {
    expect(classifyResponse(html("slow down", 429, undefined, { "retry-after": "120" }), "https://example.cz/search")).toMatchObject({
      outcome: "rate_limited",
      retryAfterSec: 120,
    });
  });
  it("detects a redirect to a login page", () => {
    expect(classifyResponse(html("login", 200, "https://www.facebook.com/login/?next=x"), "https://www.facebook.com/groups/1").outcome).toBe("blocked");
  });
  it("reports other errors", () => {
    expect(classifyResponse(html("oops", 500), "https://example.cz/").outcome).toBe("http_error");
    expect(classifyResponse(html("nope", 403), "https://example.cz/").outcome).toBe("blocked");
  });
  it("does not treat JSON mentioning captcha as blocked", () => {
    const r = classifyResponse({ status: 200, url: "https://api.example.cz/x", headers: new Headers({ "content-type": "application/json" }), body: '{"captcha":false}' }, "https://api.example.cz/x");
    expect(r.outcome).toBe("ok");
  });
});

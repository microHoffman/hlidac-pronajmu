import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Db } from "../src/db/db.ts";
import { incidentsDir, listIncidents, maybeOpenIncident, readIncident, writeIncident } from "../src/health/incidents.ts";
import { incidentMessage } from "../src/notify/telegram.ts";

const change = (to: string) => ({ source: "idnes", from: "ok", to, detail: "list container missing", since: null, lastOkAt: null, backoffUntil: null });

describe("incidents", () => {
  it("opens one incident per source per day, only for fixable failures", () => {
    const db = new Db(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "inc-"));
    expect(maybeOpenIncident(db, dir, change("blocked"), null)).toBeNull();
    expect(maybeOpenIncident(db, dir, change("rate_limited"), null)).toBeNull();
    const inc = maybeOpenIncident(db, dir, change("schema_changed"), "<html>…</html>", new Date("2026-12-07T10:00:00Z"))!;
    expect(inc).toMatchObject({ source: "idnes", status: "new", sample: "<html>…</html>", id: "idnes-20261207T1000" });
    expect(maybeOpenIncident(db, dir, change("http_error"), null, new Date("2026-12-07T18:00:00Z"))).toBeNull();
    expect(maybeOpenIncident(db, dir, change("http_error"), null, new Date("2026-12-08T09:00:00Z"))).not.toBeNull();
    expect(listIncidents(dir).map((i) => i.id).sort()).toEqual(["idnes-20261207T1000", "idnes-20261208T0900"]);
    expect(readdirSync(incidentsDir(dir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("round-trips state changes and refuses odd ids", () => {
    const db = new Db(":memory:");
    const dir = mkdtempSync(join(tmpdir(), "inc-"));
    const inc = maybeOpenIncident(db, dir, change("schema_changed"), null)!;
    writeIncident(dir, { ...inc, status: "fixed", summary: "Portál přejmenoval pole.", diffstat: " src/sources/idnes.ts | 4 ++--", branch: `fix/${inc.id}` });
    const back = readIncident(dir, inc.id)!;
    expect(back.status).toBe("fixed");
    expect(readIncident(dir, "../../etc/passwd")).toBeNull();
    expect(incidentMessage(back)).toContain("Claude navrhl opravu");
    expect(incidentMessage({ ...back, status: "working" })).toBeNull();
    expect(incidentMessage({ ...back, status: "apply_failed", error: "merge <conflict>" })).toContain("&lt;conflict&gt;");
  });
});

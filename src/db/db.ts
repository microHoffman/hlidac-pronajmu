import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { knownFees, type Geo, type Listing } from "../domain/listing.ts";
import type { AiResult } from "../ai/schema.ts";
import type { AlertContext } from "../pipeline/context.ts";
import type { Outcome } from "../http/classify.ts";
import { fromHex, toHex, type PhotoHash } from "../pipeline/photos.ts";

const MIGRATIONS: string[] = [
  `CREATE TABLE listings (
     id INTEGER PRIMARY KEY,
     source TEXT NOT NULL,
     source_id TEXT NOT NULL,
     url TEXT NOT NULL,
     title TEXT NOT NULL,
     disposition TEXT,
     area_m2 REAL,
     rent_czk REAL,
     fees_json TEXT NOT NULL DEFAULT '{}',
     deposit_czk REAL,
     commission_czk REAL,
     address TEXT,
     city TEXT,
     district TEXT,
     lat REAL,
     lng REAL,
     floor INTEGER,
     furnished TEXT,
     available_from TEXT,
     pets_allowed INTEGER,
     description TEXT,
     images_json TEXT NOT NULL DEFAULT '[]',
     contact_json TEXT,
     posted_at TEXT,
     first_seen_at TEXT NOT NULL,
     last_seen_at TEXT NOT NULL,
     has_detail INTEGER NOT NULL DEFAULT 0,
     verdict TEXT NOT NULL,
     verdict_reasons_json TEXT NOT NULL DEFAULT '[]',
     notify_status TEXT NOT NULL,
     notify_attempts INTEGER NOT NULL DEFAULT 0,
     notified_at TEXT,
     raw_json TEXT,
     UNIQUE (source, source_id)
   )`,
  `CREATE INDEX listings_notify ON listings (notify_status)`,
  `CREATE TABLE price_history (
     listing_id INTEGER NOT NULL REFERENCES listings(id),
     seen_at TEXT NOT NULL,
     rent_czk REAL,
     fees_total_czk REAL
   )`,
  `CREATE TABLE source_state (
     source TEXT PRIMARY KEY,
     seeded_at TEXT,
     status TEXT NOT NULL DEFAULT 'ok',
     status_since TEXT,
     status_detail TEXT,
     last_ok_at TEXT,
     consecutive_failures INTEGER NOT NULL DEFAULT 0,
     consecutive_empty INTEGER NOT NULL DEFAULT 0,
     backoff_until TEXT,
     alerted_status TEXT NOT NULL DEFAULT 'ok'
   )`,
  `CREATE TABLE source_runs (
     id INTEGER PRIMARY KEY,
     source TEXT NOT NULL,
     started_at TEXT NOT NULL,
     finished_at TEXT NOT NULL,
     outcome TEXT NOT NULL,
     detail TEXT,
     items INTEGER NOT NULL DEFAULT 0,
     new_items INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)`,
  // AI judging (milestone 3). ai_status: pending | done | failed | skipped | off
  `ALTER TABLE listings ADD COLUMN ai_status TEXT`,
  `ALTER TABLE listings ADD COLUMN ai_json TEXT`,
  `CREATE TABLE ai_calls (
     id INTEGER PRIMARY KEY,
     listing_id INTEGER,
     at TEXT NOT NULL,
     provider TEXT NOT NULL,
     ms INTEGER NOT NULL,
     input_tokens INTEGER NOT NULL DEFAULT 0,
     cached_input_tokens INTEGER NOT NULL DEFAULT 0,
     output_tokens INTEGER NOT NULL DEFAULT 0,
     images INTEGER NOT NULL DEFAULT 0,
     ok INTEGER NOT NULL,
     error TEXT
   )`,
  // Duplicates, removed listings, rechecks (milestone 3). group_id = id of the first copy of the same flat.
  `ALTER TABLE listings ADD COLUMN group_id INTEGER`,
  `ALTER TABLE listings ADD COLUMN removed_at TEXT`,
  `ALTER TABLE listings ADD COLUMN checked_at TEXT`,
  `UPDATE listings SET group_id = id WHERE group_id IS NULL`,
  `CREATE INDEX listings_group ON listings (group_id)`,
  `CREATE INDEX listings_dupe ON listings (disposition, first_seen_at)`,
  // Short messages for the main chat (price drops etc.), sent by the same loop as alerts.
  `CREATE TABLE outbox (
     id INTEGER PRIMARY KEY,
     listing_id INTEGER,
     kind TEXT NOT NULL,
     html TEXT NOT NULL,
     url TEXT,
     created_at TEXT NOT NULL,
     sent_at TEXT,
     attempts INTEGER NOT NULL DEFAULT 0
   )`,
  // Your 👍/👎 on alerts; recent ones are shown to the AI as examples of what you like.
  `ALTER TABLE listings ADD COLUMN feedback TEXT`,
  `ALTER TABLE listings ADD COLUMN feedback_at TEXT`,
  // Eval set: your own judgement of a listing, to measure how well the AI agrees (dashboard /eval).
  `ALTER TABLE listings ADD COLUMN label TEXT`,
  `ALTER TABLE listings ADD COLUMN label_note TEXT`,
  `ALTER TABLE listings ADD COLUMN label_at TEXT`,
  // Approximate location looked up from the address text (OpenStreetMap), kept apart from the source's GPS.
  `ALTER TABLE listings ADD COLUMN geo_json TEXT`,
  `CREATE TABLE geocode_cache (query TEXT PRIMARY KEY, result_json TEXT, at TEXT NOT NULL)`,
  // Photo fingerprints for duplicate matching (two 64-bit dHashes per photo, hex).
  `CREATE TABLE photo_hashes (listing_id INTEGER NOT NULL, idx INTEGER NOT NULL, full_hash TEXT NOT NULL, centre_hash TEXT NOT NULL, PRIMARY KEY (listing_id, idx))`,
  // Listings whose photos were fingerprinted (also those with no usable photo), so they aren't downloaded again.
  `ALTER TABLE listings ADD COLUMN photos_hashed_at TEXT`,
  // The AI's answer to "are these two listings the same flat?", asked once per pair (a < b).
  `CREATE TABLE dupe_checks (a INTEGER NOT NULL, b INTEGER NOT NULL, same INTEGER NOT NULL, confidence INTEGER NOT NULL, reason TEXT, at TEXT NOT NULL, PRIMARY KEY (a, b))`,
  // Sreality photos stored on the first day lack the resize filter the CDN requires (401 without it).
  `UPDATE listings SET images_json = (
     SELECT json_group_array(CASE WHEN value LIKE '%sdn.cz/%' AND instr(value, '?') = 0 THEN value || '?fl=res,749,562,3|shr,,20|jpg,90' ELSE value END)
     FROM json_each(listings.images_json))
   WHERE source = 'sreality' AND images_json LIKE '%sdn.cz/%' AND images_json NOT LIKE '%?fl=%'`,
  // Your own progress with a flat (dashboard): when you contacted the landlord, the viewing (Prague local time
  // "YYYY-MM-DDTHH:MM") and a note. Interesting / not interesting is the existing feedback (👍/👎).
  `ALTER TABLE listings ADD COLUMN contacted_at TEXT`,
  `ALTER TABLE listings ADD COLUMN viewing_at TEXT`,
  `ALTER TABLE listings ADD COLUMN viewing_note TEXT`,
  // Whether a 👍/👎 is shown to the AI as an example (0: rated for a reason that says nothing about your taste).
  `ALTER TABLE listings ADD COLUMN feedback_teach INTEGER NOT NULL DEFAULT 1`,
];

export type Label = "good" | "maybe" | "bad";

export interface OutboxItem {
  id: number;
  listingId: number | null;
  kind: string;
  html: string;
  url: string | null;
  attempts: number;
}

export type AiStatus = "pending" | "done" | "failed" | "skipped" | "off";

export interface PendingNotification {
  id: number;
  listing: Listing;
  verdict: Verdict;
  reasons: string[];
  attempts: number;
  ai: AiResult | null;
  groupId: number | null;
  firstSeenAt: string;
  /** Filled in just before sending. */
  context?: AlertContext;
}

/** A stored listing with its bookkeeping, for duplicate matching and rechecks. */
export interface StoredListing {
  id: number;
  listing: Listing;
  groupId: number;
  notifyStatus: NotifyStatus;
  firstSeenAt: string;
  removedAt: string | null;
  feesTotal: number | null;
  aiStatus: string | null;
}

export type Verdict = "candidate" | "maybe" | "rejected";
/** duplicate = another copy of an already alerted flat. */
export type NotifyStatus = "pending" | "sent" | "skipped" | "seeded" | "failed" | "duplicate";

export interface ListingRow {
  id: number;
  source: string;
  source_id: string;
  verdict: Verdict;
  notify_status: NotifyStatus;
  notify_attempts: number;
  rent_czk: number | null;
  has_detail: number;
}

export interface SourceState {
  source: string;
  seeded_at: string | null;
  status: string;
  status_since: string | null;
  status_detail: string | null;
  last_ok_at: string | null;
  consecutive_failures: number;
  consecutive_empty: number;
  backoff_until: string | null;
  alerted_status: string;
}

export class Db {
  readonly sql: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.sql = new DatabaseSync(path);
    // busy_timeout: the bot and one-off commands (regroup, eval) write to the same file; wait instead of failing.
    this.sql.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 10000;");
    this.migrate();
  }

  private migrate(): void {
    this.sql.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
    const row = this.sql.prepare("SELECT version FROM schema_version").get() as { version: number } | undefined;
    let version = row?.version ?? 0;
    if (!row) this.sql.prepare("INSERT INTO schema_version (version) VALUES (0)").run();
    for (; version < MIGRATIONS.length; version++) {
      this.sql.exec("BEGIN");
      try {
        this.sql.exec(MIGRATIONS[version] as string);
        this.sql.prepare("UPDATE schema_version SET version = ?").run(version + 1);
        this.sql.exec("COMMIT");
      } catch (e) {
        this.sql.exec("ROLLBACK");
        throw e;
      }
    }
  }

  getListing(source: string, sourceId: string): ListingRow | undefined {
    return this.sql
      .prepare("SELECT id, source, source_id, verdict, notify_status, notify_attempts, rent_czk, has_detail FROM listings WHERE source = ? AND source_id = ?")
      .get(source, sourceId) as ListingRow | undefined;
  }

  insertListing(l: Listing, opts: { verdict: Verdict; reasons: string[]; notifyStatus: NotifyStatus; hasDetail: boolean; now: string; aiStatus?: AiStatus | null; groupId?: number | null }): number {
    const r = this.sql
      .prepare(
        `INSERT INTO listings (source, source_id, url, title, disposition, area_m2, rent_czk, fees_json, deposit_czk, commission_czk,
           address, city, district, lat, lng, floor, furnished, available_from, pets_allowed, description, images_json, contact_json,
           posted_at, first_seen_at, last_seen_at, has_detail, verdict, verdict_reasons_json, notify_status, raw_json, ai_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        l.source, l.sourceId, l.url, l.title, l.disposition, l.areaM2, l.rentCzk, JSON.stringify(l.fees), l.depositCzk, l.commissionCzk,
        l.address, l.city, l.district, l.gps?.lat ?? null, l.gps?.lng ?? null, l.floor, l.furnished, l.availableFrom,
        l.petsAllowed == null ? null : Number(l.petsAllowed), l.description, JSON.stringify(l.images),
        l.contact ? JSON.stringify(l.contact) : null, l.postedAt, opts.now, opts.now, Number(opts.hasDetail), opts.verdict,
        JSON.stringify(opts.reasons), opts.notifyStatus, JSON.stringify(l.raw), opts.aiStatus ?? null,
      );
    const id = Number(r.lastInsertRowid);
    this.sql.prepare("UPDATE listings SET group_id = ? WHERE id = ?").run(opts.groupId ?? id, id);
    this.sql.prepare("INSERT INTO price_history (listing_id, seen_at, rent_czk, fees_total_czk) VALUES (?, ?, ?, ?)").run(
      id, opts.now, l.rentCzk, knownFees(l.fees),
    );
    return id;
  }

  /** Store the full detail of a listing kept so far with list data only, and the pre-filter verdict on it. */
  saveDetail(id: number, l: Listing, v: { verdict: Verdict; reasons: string[] }, now: string): void {
    this.sql
      .prepare(
        `UPDATE listings SET title = ?, disposition = ?, area_m2 = ?, rent_czk = COALESCE(?, rent_czk), fees_json = ?, deposit_czk = ?, commission_czk = ?, address = ?,
           city = ?, district = ?, lat = ?, lng = ?, floor = ?, furnished = ?, available_from = ?, pets_allowed = ?, description = ?,
           images_json = ?, contact_json = ?, posted_at = ?, raw_json = ?, has_detail = 1, verdict = ?, verdict_reasons_json = ?,
           checked_at = ?, last_seen_at = ? WHERE id = ?`,
      )
      .run(
        l.title, l.disposition, l.areaM2, l.rentCzk, JSON.stringify(l.fees), l.depositCzk, l.commissionCzk, l.address, l.city, l.district,
        l.gps?.lat ?? null, l.gps?.lng ?? null, l.floor, l.furnished, l.availableFrom, l.petsAllowed == null ? null : Number(l.petsAllowed),
        l.description, JSON.stringify(l.images), l.contact ? JSON.stringify(l.contact) : null, l.postedAt, JSON.stringify(l.raw),
        v.verdict, JSON.stringify(v.reasons), now, now, id,
      );
    this.updatePrice(id, l.rentCzk, knownFees(l.fees), now);
  }

  /**
   * Listings stored silently on a source's first run that the AI never judged and you never labelled, still
   * online and not turned down by the pre-filter.
   */
  unjudgedSeeded(): StoredListing[] {
    return (
      this.sql
        .prepare(
          `SELECT * FROM listings WHERE notify_status = 'seeded' AND ai_status IS NULL AND removed_at IS NULL
             AND verdict != 'rejected' AND label IS NULL ORDER BY first_seen_at DESC`,
        )
        .all() as Array<Record<string, unknown>>
    ).map(toStored);
  }

  /** Refresh last_seen and record a rent/fee change. Returns the previous values when they changed. */
  touchListing(row: ListingRow, rentCzk: number | null, now: string, feesTotal: number | null = null): { rent: number | null } | null {
    this.sql.prepare("UPDATE listings SET last_seen_at = ? WHERE id = ?").run(now, row.id);
    return this.updatePrice(row.id, rentCzk, feesTotal, now);
  }

  /** Store a new rent / fee total if it differs from the last one. Returns the previous rent when anything changed. */
  updatePrice(id: number, rentCzk: number | null, feesTotal: number | null, now: string): { rent: number | null } | null {
    const last = this.sql
      .prepare("SELECT rent_czk, fees_total_czk FROM price_history WHERE listing_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(id) as { rent_czk: number | null; fees_total_czk: number | null } | undefined;
    const rentChanged = rentCzk != null && last?.rent_czk != null && rentCzk !== last.rent_czk;
    const feesChanged = feesTotal != null && last?.fees_total_czk != null && feesTotal !== last.fees_total_czk;
    if (!rentChanged && !feesChanged) return null;
    this.sql.prepare("INSERT INTO price_history (listing_id, seen_at, rent_czk, fees_total_czk) VALUES (?, ?, ?, ?)").run(
      id, now, rentCzk ?? last?.rent_czk ?? null, feesTotal ?? last?.fees_total_czk ?? null,
    );
    if (rentChanged) this.sql.prepare("UPDATE listings SET rent_czk = ? WHERE id = ?").run(rentCzk, id);
    return { rent: last?.rent_czk ?? null };
  }

  priceHistory(id: number): Array<{ seen_at: string; rent_czk: number | null; fees_total_czk: number | null }> {
    return this.sql.prepare("SELECT seen_at, rent_czk, fees_total_czk FROM price_history WHERE listing_id = ? ORDER BY rowid").all(id) as Array<{
      seen_at: string;
      rent_czk: number | null;
      fees_total_czk: number | null;
    }>;
  }

  /** Listings of the same layout (or with none known) first seen since a date: candidates for duplicate matching. */
  dupeCandidates(disposition: string | null, sinceIso: string): StoredListing[] {
    const rows = (
      disposition
        ? this.sql.prepare("SELECT * FROM listings WHERE (disposition = ? OR disposition IS NULL) AND first_seen_at >= ? ORDER BY id").all(disposition, sinceIso)
        : this.sql.prepare("SELECT * FROM listings WHERE first_seen_at >= ? ORDER BY id").all(sinceIso)
    ) as Array<Record<string, unknown>>;
    return rows.map(toStored);
  }

  savePhotoHashes(id: number, hashes: PhotoHash[], now: string): void {
    this.sql.prepare("DELETE FROM photo_hashes WHERE listing_id = ?").run(id);
    const ins = this.sql.prepare("INSERT INTO photo_hashes (listing_id, idx, full_hash, centre_hash) VALUES (?, ?, ?, ?)");
    hashes.forEach((h, i) => ins.run(id, i, toHex(h.full), toHex(h.centre)));
    this.sql.prepare("UPDATE listings SET photos_hashed_at = ? WHERE id = ?").run(now, id);
  }

  photoHashes(ids: number[]): Map<number, PhotoHash[]> {
    const out = new Map<number, PhotoHash[]>();
    if (!ids.length) return out;
    const rows = this.sql
      .prepare("SELECT listing_id, full_hash, centre_hash FROM photo_hashes WHERE listing_id IN (SELECT value FROM json_each(?)) ORDER BY listing_id, idx")
      .all(JSON.stringify(ids)) as Array<{ listing_id: number; full_hash: string; centre_hash: string }>;
    for (const r of rows) {
      const list = out.get(r.listing_id) ?? out.set(r.listing_id, []).get(r.listing_id)!;
      list.push({ full: fromHex(r.full_hash), centre: fromHex(r.centre_hash) });
    }
    return out;
  }

  /** Listings since a date whose photos were never fingerprinted, newest first. */
  unhashed(sinceIso: string, limit: number): StoredListing[] {
    return (
      this.sql
        .prepare("SELECT * FROM listings WHERE photos_hashed_at IS NULL AND images_json != '[]' AND first_seen_at >= ? ORDER BY id DESC LIMIT ?")
        .all(sinceIso, limit) as Array<Record<string, unknown>>
    ).map(toStored);
  }

  /** Put the listings of several groups into one (the lowest group id). Returns that id. */
  mergeGroups(groupIds: number[]): number {
    const target = Math.min(...groupIds);
    const others = groupIds.filter((g) => g !== target);
    if (others.length) this.sql.prepare("UPDATE listings SET group_id = ? WHERE group_id IN (SELECT value FROM json_each(?))").run(target, JSON.stringify(others));
    return target;
  }

  getDupeCheck(x: number, y: number): { same: boolean; confidence: number; reason: string | null } | undefined {
    const r = this.sql.prepare("SELECT same, confidence, reason FROM dupe_checks WHERE a = ? AND b = ?").get(Math.min(x, y), Math.max(x, y)) as
      | { same: number; confidence: number; reason: string | null }
      | undefined;
    return r ? { same: !!r.same, confidence: r.confidence, reason: r.reason } : undefined;
  }

  saveDupeCheck(x: number, y: number, r: { same: boolean; confidence: number; reason: string | null }): void {
    this.sql
      .prepare("INSERT OR REPLACE INTO dupe_checks (a, b, same, confidence, reason, at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(Math.min(x, y), Math.max(x, y), Number(r.same), r.confidence, r.reason, new Date().toISOString());
  }

  /** Replace a listing's photos (portals swap them; old links start returning 404). */
  setImages(id: number, images: string[]): void {
    this.sql.prepare("UPDATE listings SET images_json = ?, photos_hashed_at = NULL WHERE id = ?").run(JSON.stringify(images), id);
  }

  groupMembers(groupId: number): StoredListing[] {
    return (this.sql.prepare("SELECT * FROM listings WHERE group_id = ? ORDER BY id").all(groupId) as Array<Record<string, unknown>>).map(toStored);
  }

  getStored(id: number): StoredListing | undefined {
    const r = this.sql.prepare("SELECT * FROM listings WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return r ? toStored(r) : undefined;
  }

  /** Rent per m² of comparable listings (same district, or same city) seen since a date. */
  rentPerM2Samples(where: { district?: string | null; city?: string | null }, sinceIso: string): number[] {
    const col = where.district ? "district" : "city";
    const val = where.district ?? where.city;
    if (!val) return [];
    const rows = this.sql
      .prepare(`SELECT rent_czk / area_m2 AS v FROM listings WHERE ${col} = ? AND first_seen_at >= ? AND rent_czk > 0 AND area_m2 >= 15`)
      .all(val, sinceIso) as Array<{ v: number }>;
    return rows.map((r) => r.v);
  }

  /** Alerted listings not checked recently: rechecked for price changes and removal. */
  recheckQueue(limit: number, checkedBeforeIso: string, firstSeenAfterIso: string): StoredListing[] {
    return (
      this.sql
        .prepare(
          `SELECT * FROM listings WHERE notify_status = 'sent' AND removed_at IS NULL AND first_seen_at >= ?
             AND (checked_at IS NULL OR checked_at < ?) ORDER BY COALESCE(checked_at, '') LIMIT ?`,
        )
        .all(firstSeenAfterIso, checkedBeforeIso, limit) as Array<Record<string, unknown>>
    ).map(toStored);
  }

  enqueue(item: { listingId: number | null; kind: string; html: string; url?: string | null }): void {
    this.sql
      .prepare("INSERT INTO outbox (listing_id, kind, html, url, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(item.listingId, item.kind, item.html, item.url ?? null, new Date().toISOString());
  }

  pendingOutbox(limit = 20): OutboxItem[] {
    const rows = this.sql
      .prepare("SELECT id, listing_id, kind, html, url, attempts FROM outbox WHERE sent_at IS NULL AND attempts < 5 ORDER BY id LIMIT ?")
      .all(limit) as Array<{ id: number; listing_id: number | null; kind: string; html: string; url: string | null; attempts: number }>;
    return rows.map((r) => ({ id: r.id, listingId: r.listing_id, kind: r.kind, html: r.html, url: r.url, attempts: r.attempts }));
  }

  outboxDone(id: number, ok: boolean): void {
    if (ok) this.sql.prepare("UPDATE outbox SET sent_at = ?, attempts = attempts + 1 WHERE id = ?").run(new Date().toISOString(), id);
    else this.sql.prepare("UPDATE outbox SET attempts = attempts + 1 WHERE id = ?").run(id);
  }

  /**
   * The eval sample: AI-judged listings, about 40 % of them ones the AI turned down. Chosen once and kept
   * (meta eval_ids), extended by `more` when asked.
   */
  evalIds(target = 30): number[] {
    const ids = JSON.parse(this.getMeta("eval_ids") ?? "[]") as number[];
    const missing = target - ids.length;
    if (missing > 0) {
      const pick = (cond: string, n: number) =>
        n <= 0
          ? []
          : (this.sql
              .prepare(`SELECT id FROM listings WHERE ai_status = 'done' AND ${cond} AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY random() LIMIT ?`)
              .all(JSON.stringify(ids), n) as Array<{ id: number }>).map((r) => r.id);
      const rejected = pick("notify_status = 'skipped'", Math.round(missing * 0.4));
      const alerted = pick("notify_status IN ('sent', 'pending', 'failed')", missing - rejected.length);
      const added = [...rejected, ...alerted].sort(() => Math.random() - 0.5);
      if (added.length) this.setMeta("eval_ids", JSON.stringify([...ids, ...added]));
      return [...ids, ...added];
    }
    return ids;
  }

  setLabel(id: number, label: Label | null, note: string | null): void {
    this.sql.prepare("UPDATE listings SET label = ?, label_note = ?, label_at = ? WHERE id = ?").run(label, note || null, label ? new Date().toISOString() : null, id);
  }

  /** Labelled listings with what the AI said when they were first seen. */
  labelled(): Array<{ id: number; label: Label; note: string | null; aiVerdict: string | null; aiScore: number | null; reasons: string[]; title: string; url: string }> {
    const rows = this.sql
      .prepare(
        `SELECT id, label, label_note, title, url, verdict_reasons_json, json_extract(ai_json, '$.verdict') AS v, json_extract(ai_json, '$.fit_score') AS s
         FROM listings WHERE label IS NOT NULL ORDER BY label_at`,
      )
      .all() as Array<{ id: number; label: Label; label_note: string | null; title: string; url: string; verdict_reasons_json: string; v: string | null; s: number | null }>;
    return rows.map((r) => ({ id: r.id, label: r.label, note: r.label_note, aiVerdict: r.v, aiScore: r.s, reasons: JSON.parse(r.verdict_reasons_json) as string[], title: r.title, url: r.url }));
  }

  /** Rate a listing (null clears). teach: whether the AI may learn from it; omitted keeps the current choice. */
  setFeedback(id: number, value: "up" | "down" | null, teach?: boolean): void {
    this.sql
      .prepare("UPDATE listings SET feedback = ?, feedback_at = ?, feedback_teach = CASE WHEN ? IS NULL THEN 1 ELSE COALESCE(?, feedback_teach) END WHERE id = ?")
      .run(value, value ? new Date().toISOString() : null, value, teach == null ? null : Number(teach), id);
  }

  /** Let the AI learn from a rating, or not. */
  setFeedbackTeach(id: number, teach: boolean): void {
    this.sql.prepare("UPDATE listings SET feedback_teach = ? WHERE id = ?").run(Number(teach), id);
  }

  /** Mark that you contacted the landlord (or undo it). Contacting implies interest. */
  setContacted(id: number, on: boolean): void {
    const now = new Date().toISOString();
    if (on) this.sql.prepare("UPDATE listings SET contacted_at = COALESCE(contacted_at, ?), feedback = COALESCE(feedback, 'up'), feedback_at = COALESCE(feedback_at, ?) WHERE id = ?").run(now, now, id);
    else this.sql.prepare("UPDATE listings SET contacted_at = NULL WHERE id = ?").run(id);
  }

  /** Schedule a viewing (local time "YYYY-MM-DDTHH:MM") with a note, or clear it with null. Implies interest. */
  setViewing(id: number, at: string | null, note: string | null): void {
    const now = new Date().toISOString();
    if (at) this.sql.prepare("UPDATE listings SET viewing_at = ?, viewing_note = ?, feedback = COALESCE(feedback, 'up'), feedback_at = COALESCE(feedback_at, ?) WHERE id = ?").run(at, note, now, id);
    else this.sql.prepare("UPDATE listings SET viewing_at = NULL, viewing_note = NULL WHERE id = ?").run(id);
  }

  /** Latest rated listings the AI may learn from, for the AI prompt. */
  recentFeedback(limit = 12): Array<{ value: "up" | "down"; listing: Listing; ai: AiResult | null }> {
    const rows = this.sql
      .prepare("SELECT * FROM listings WHERE feedback IS NOT NULL AND feedback_teach = 1 ORDER BY feedback_at DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({ value: r.feedback as "up" | "down", listing: rowToListing(r), ai: r.ai_json ? (JSON.parse(r.ai_json as string) as AiResult) : null }));
  }

  markChecked(id: number, now: string, removed = false): void {
    this.sql.prepare("UPDATE listings SET checked_at = ?, removed_at = CASE WHEN ? THEN ? ELSE removed_at END WHERE id = ?").run(now, Number(removed), now, id);
  }

  /** Alerts ready to send: listings still waiting for the AI are held back. */
  pendingNotifications(limit = 20): PendingNotification[] {
    const rows = this.sql
      .prepare("SELECT * FROM listings WHERE notify_status = 'pending' AND (ai_status IS NULL OR ai_status != 'pending') ORDER BY first_seen_at LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(toPending);
  }

  /** Listings waiting for the AI. */
  aiQueue(limit = 5): PendingNotification[] {
    const rows = this.sql
      .prepare("SELECT * FROM listings WHERE notify_status = 'pending' AND ai_status = 'pending' ORDER BY first_seen_at LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map(toPending);
  }

  getPending(id: number): PendingNotification | undefined {
    const r = this.sql.prepare("SELECT * FROM listings WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return r ? toPending(r) : undefined;
  }

  saveAi(id: number, patch: { status: AiStatus; result?: AiResult | null; verdict?: Verdict; reasons?: string[]; notifyStatus?: NotifyStatus }): void {
    this.sql
      .prepare(
        `UPDATE listings SET ai_status = ?, ai_json = COALESCE(?, ai_json), verdict = COALESCE(?, verdict),
           verdict_reasons_json = COALESCE(?, verdict_reasons_json), notify_status = COALESCE(?, notify_status) WHERE id = ?`,
      )
      .run(
        patch.status, patch.result ? JSON.stringify(patch.result) : null, patch.verdict ?? null,
        patch.reasons ? JSON.stringify(patch.reasons) : null, patch.notifyStatus ?? null, id,
      );
  }

  recordAiCall(c: { listingId: number | null; provider: string; ms: number; inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; images?: number; ok: boolean; error?: string }): void {
    this.sql
      .prepare("INSERT INTO ai_calls (listing_id, at, provider, ms, input_tokens, cached_input_tokens, output_tokens, images, ok, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(c.listingId, new Date().toISOString(), c.provider, c.ms, c.inputTokens ?? 0, c.cachedInputTokens ?? 0, c.outputTokens ?? 0, c.images ?? 0, Number(c.ok), c.error ?? null);
  }

  aiUsageSince(sinceIso: string): { calls: number; failures: number; input: number; cached: number; output: number; avgMs: number } {
    const r = this.sql
      .prepare(
        `SELECT COUNT(*) AS calls, COALESCE(SUM(1 - ok), 0) AS failures, COALESCE(SUM(input_tokens), 0) AS input,
           COALESCE(SUM(cached_input_tokens), 0) AS cached, COALESCE(SUM(output_tokens), 0) AS output, COALESCE(AVG(CASE WHEN ok THEN ms END), 0) AS avgMs
         FROM ai_calls WHERE at >= ?`,
      )
      .get(sinceIso) as { calls: number; failures: number; input: number; cached: number; output: number; avgMs: number };
    return r;
  }

  /** Recent listings the AI turned down, newest first. */
  /** Alerts sent since a time, newest first. */
  recentSent(sinceIso: string, limit = 15): Array<{ id: number; url: string; title: string; rent: number | null; score: number | null; source: string }> {
    return this.sql
      .prepare(
        `SELECT id, url, title, rent_czk AS rent, source, json_extract(ai_json, '$.fit_score') AS score
         FROM listings WHERE notify_status = 'sent' AND notified_at >= ? ORDER BY notified_at DESC LIMIT ?`,
      )
      .all(sinceIso, limit) as Array<{ id: number; url: string; title: string; rent: number | null; score: number | null; source: string }>;
  }

  /** Listings first seen since a time, by what happened to them. */
  intakeSince(sinceIso: string): Record<string, number> {
    const rows = this.sql
      .prepare("SELECT notify_status AS s, COUNT(*) AS n FROM listings WHERE first_seen_at >= ? GROUP BY notify_status")
      .all(sinceIso) as Array<{ s: string; n: number }>;
    return Object.fromEntries(rows.map((r) => [r.s, r.n]));
  }

  aiRejected(limit = 10): Array<{ url: string; title: string; reasons: string[] }> {
    const rows = this.sql
      .prepare("SELECT url, title, verdict_reasons_json FROM listings WHERE ai_status = 'done' AND notify_status = 'skipped' ORDER BY first_seen_at DESC LIMIT ?")
      .all(limit) as Array<{ url: string; title: string; verdict_reasons_json: string }>;
    return rows.map((r) => ({ url: r.url, title: r.title, reasons: JSON.parse(r.verdict_reasons_json) as string[] }));
  }

  setNotifyStatus(id: number, status: NotifyStatus, now: string): void {
    this.sql
      .prepare("UPDATE listings SET notify_status = ?, notify_attempts = notify_attempts + 1, notified_at = CASE WHEN ? = 'sent' THEN ? ELSE notified_at END WHERE id = ?")
      .run(status, status, now, id);
  }

  bumpNotifyAttempt(id: number): void {
    this.sql.prepare("UPDATE listings SET notify_attempts = notify_attempts + 1 WHERE id = ?").run(id);
  }

  sourceState(source: string): SourceState {
    this.sql.prepare("INSERT OR IGNORE INTO source_state (source) VALUES (?)").run(source);
    return this.sql.prepare("SELECT * FROM source_state WHERE source = ?").get(source) as unknown as SourceState;
  }

  updateSourceState(source: string, patch: Partial<Omit<SourceState, "source">>): void {
    const keys = Object.keys(patch);
    if (!keys.length) return;
    this.sql.prepare("INSERT OR IGNORE INTO source_state (source) VALUES (?)").run(source);
    const set = keys.map((k) => `${k} = ?`).join(", ");
    this.sql.prepare(`UPDATE source_state SET ${set} WHERE source = ?`).run(...(Object.values(patch) as Array<string | number | null>), source);
  }

  allSourceStates(): SourceState[] {
    return this.sql.prepare("SELECT * FROM source_state ORDER BY source").all() as unknown as SourceState[];
  }

  recordRun(run: { source: string; startedAt: string; finishedAt: string; outcome: Outcome; detail: string; items: number; newItems: number }): void {
    this.sql
      .prepare("INSERT INTO source_runs (source, started_at, finished_at, outcome, detail, items, new_items) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(run.source, run.startedAt, run.finishedAt, run.outcome, run.detail, run.items, run.newItems);
  }

  lastRunAt(source: string): string | null {
    const r = this.sql.prepare("SELECT MAX(started_at) AS t FROM source_runs WHERE source = ?").get(source) as { t: string | null } | undefined;
    return r?.t ?? null;
  }

  countsSince(sinceIso: string): Array<{ source: string; runs: number; failures: number; new_items: number }> {
    return this.sql
      .prepare(
        `SELECT source, COUNT(*) AS runs, SUM(CASE WHEN outcome NOT IN ('ok','empty') THEN 1 ELSE 0 END) AS failures, SUM(new_items) AS new_items
         FROM source_runs WHERE started_at >= ? GROUP BY source ORDER BY source`,
      )
      .all(sinceIso) as Array<{ source: string; runs: number; failures: number; new_items: number }>;
  }

  /** Recent listings worth showing that have neither GPS nor a looked-up location, with what the AI read. */
  needingGeo(sinceIso: string, limit: number): Array<{ id: number; listing: Listing; aiLocation: { street: string | null; area: string | null; town: string | null } | null }> {
    const rows = this.sql
      .prepare("SELECT * FROM listings WHERE lat IS NULL AND geo_json IS NULL AND verdict != 'rejected' AND first_seen_at > ? ORDER BY first_seen_at DESC LIMIT ?")
      .all(sinceIso, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const ai = r.ai_json ? (JSON.parse(r.ai_json as string) as Partial<AiResult>) : null;
      return { id: r.id as number, listing: rowToListing(r), aiLocation: ai?.location ?? null };
    });
  }

  setGeo(id: number, geo: Geo | null): void {
    this.sql.prepare("UPDATE listings SET geo_json = ? WHERE id = ?").run(geo ? JSON.stringify(geo) : null, id);
  }

  /** Cache of address lookups: undefined = never asked, null = asked and not found. */
  readonly geocodeCache = {
    get: (query: string): Geo | null | undefined => {
      const r = this.sql.prepare("SELECT result_json FROM geocode_cache WHERE query = ?").get(query) as { result_json: string | null } | undefined;
      return r ? (r.result_json ? (JSON.parse(r.result_json) as Geo) : null) : undefined;
    },
    put: (query: string, result: Geo | null): void => {
      this.sql.prepare("INSERT OR REPLACE INTO geocode_cache (query, result_json, at) VALUES (?, ?, ?)").run(query, result ? JSON.stringify(result) : null, new Date().toISOString());
    },
  };

  getMeta(key: string): string | null {
    const r = this.sql.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return r?.value ?? null;
  }

  setMeta(key: string, value: string | null): void {
    if (value == null) this.sql.prepare("DELETE FROM meta WHERE key = ?").run(key);
    else this.sql.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  close(): void {
    this.sql.close();
  }
}

function toPending(r: Record<string, unknown>): PendingNotification {
  return {
    id: r.id as number,
    listing: rowToListing(r),
    verdict: r.verdict as Verdict,
    reasons: JSON.parse(r.verdict_reasons_json as string) as string[],
    attempts: r.notify_attempts as number,
    ai: r.ai_json ? (JSON.parse(r.ai_json as string) as AiResult) : null,
    groupId: (r.group_id as number | null) ?? null,
    firstSeenAt: r.first_seen_at as string,
  };
}

function toStored(r: Record<string, unknown>): StoredListing {
  const fees = JSON.parse(r.fees_json as string) as Listing["fees"];
  return {
    id: r.id as number,
    listing: rowToListing(r),
    groupId: (r.group_id as number | null) ?? (r.id as number),
    notifyStatus: r.notify_status as NotifyStatus,
    firstSeenAt: r.first_seen_at as string,
    removedAt: (r.removed_at as string | null) ?? null,
    aiStatus: (r.ai_status as string | null) ?? null,
    feesTotal: fees.total ?? (fees.service != null || fees.utilities != null ? (fees.service ?? 0) + (fees.utilities ?? 0) : null),
  };
}

function rowToListing(r: Record<string, unknown>): Listing {
  const num = (v: unknown) => (v == null ? null : Number(v));
  return {
    source: r.source as string,
    sourceId: r.source_id as string,
    url: r.url as string,
    title: r.title as string,
    disposition: (r.disposition as Listing["disposition"]) ?? null,
    areaM2: num(r.area_m2),
    rentCzk: num(r.rent_czk),
    fees: JSON.parse(r.fees_json as string) as Listing["fees"],
    depositCzk: num(r.deposit_czk),
    commissionCzk: num(r.commission_czk),
    address: (r.address as string) ?? null,
    city: (r.city as string) ?? null,
    district: (r.district as string) ?? null,
    gps: r.lat != null && r.lng != null ? { lat: Number(r.lat), lng: Number(r.lng) } : null,
    geo: r.geo_json ? (JSON.parse(r.geo_json as string) as Geo) : null,
    floor: num(r.floor),
    furnished: (r.furnished as Listing["furnished"]) ?? null,
    availableFrom: (r.available_from as string) ?? null,
    petsAllowed: r.pets_allowed == null ? null : Boolean(r.pets_allowed),
    description: (r.description as string) ?? null,
    images: JSON.parse(r.images_json as string) as string[],
    contact: r.contact_json ? (JSON.parse(r.contact_json as string) as Listing["contact"]) : null,
    postedAt: (r.posted_at as string) ?? null,
    raw: null,
  };
}

// v0.0.333 — an event of a mail as a calendar file on an address of its own.
// iPhones only offer "Add to Calendar" for a text/calendar page from a
// server, not for a file the app makes itself. Nothing is stored: the event
// travels in the address, encrypted with the server key, for an hour. (Two
// machines serve the app, so keeping it in memory wouldn't work either.)
import type { FastifyInstance } from "fastify";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { authPreHandler } from "../auth.js";
import { decrypt, encrypt } from "../crypto.js";

const LIFETIME_MS = 60 * 60_000;
const MAX_ICS = 64 * 1024;
const MAX_TOKEN = 12_000; // Node takes 16 KB of request headers in all

export async function registerCalendarFileRoutes(app: FastifyInstance) {
  app.post<{ Body: { ics?: unknown } }>("/calendar-file", {
    preHandler: authPreHandler,
    config: { rateLimit: { max: 120, timeWindow: "1 minute" } },
  }, async (req, reply) => {
    const ics = typeof req.body?.ics === "string" ? req.body.ics : "";
    if (!ics.startsWith("BEGIN:VCALENDAR") || ics.length > MAX_ICS) return reply.badRequest("calendar data required");
    const packed = deflateRawSync(Buffer.from(ics, "utf8")).toString("base64");
    const token = encrypt(JSON.stringify({ calendar: packed, until: Date.now() + LIFETIME_MS })).toString("base64url");
    if (token.length > MAX_TOKEN) return reply.code(413).send({ ok: false, error: "event too large" });
    return { path: `/calendar-file/event.ics?d=${token}` };
  });

  app.get<{ Querystring: { d?: string } }>("/calendar-file/event.ics", async (req, reply) => {
    let ics = "", until = 0;
    try {
      const data = JSON.parse(decrypt(Buffer.from(String(req.query.d || ""), "base64url"))) as { calendar: string; until: number };
      until = data.until;
      ics = inflateRawSync(Buffer.from(data.calendar, "base64"), { maxOutputLength: 4 * MAX_ICS }).toString("utf8");
    } catch { /* not one of ours */ }
    if (!ics) return reply.notFound();
    if (!(until > Date.now())) return reply.code(410).type("text/plain; charset=utf-8").send("This link has expired. Open the mail in Convooz again.");
    return reply
      .type("text/calendar; charset=utf-8")
      .header("content-disposition", 'inline; filename="event.ics"')
      .header("cache-control", "private, no-store")
      .send(ics);
  });
}

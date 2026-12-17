// SMTP send + IMAP APPEND to Sent folder.
// MIME is built once (MailComposer), sent raw via SMTP, then appended
// to the Sent folder so the user's own Sent mailbox stays consistent.
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import type Mail from "nodemailer/lib/mailer/index.js";
import { ImapFlow } from "imapflow";

export interface SendInput {
  smtp: { host: string; port: number; user: string; pass: string };
  imap: { host: string; port: number; user: string; pass: string };
  fromEmail: string;
  fromName?: string | null;
  to: string;            // single or comma-separated addresses
  cc?: string;
  bcc?: string;
  subject: string;
  text: string;
  // v0.0.280 — when set, MailComposer emits multipart/alternative with
  // text/plain + text/html parts. Inline images should already be
  // embedded as data: URIs in this string; the FE side
  // ensureBodyForQuote handles cid: → data: resolution before send.
  html?: string;
  inReplyTo?: string | null;   // RFC822 Message-ID of original, e.g. "<abc@example.com>"
  references?: string | null;
  sentFolder?: string;
  attachments?: Array<{ filename: string; content: Buffer; contentType?: string }>;
}

export interface SendResult {
  ok: boolean;
  messageId?: string;
  appended?: { folder: string; uid: number; uidValidity: number } | null;
  warning?: string;
  error?: string;
}

function splitAddresses(s: string | undefined): string[] {
  if (!s) return [];
  return s.split(/[,;]/).map(x => x.trim()).filter(Boolean);
}

async function buildMime(opts: Mail.Options): Promise<{ raw: Buffer; messageId: string }> {
  const composer = new MailComposer(opts);
  const raw: Buffer = await new Promise((resolve, reject) => {
    composer.compile().build((err, msg) => {
      if (err) reject(err);
      else resolve(msg);
    });
  });
  // Extract Message-ID from the raw header block
  const headEnd = raw.indexOf("\r\n\r\n");
  const headers = raw.toString("utf8", 0, headEnd > 0 ? headEnd : Math.min(raw.length, 8192));
  const m = headers.match(/^Message-ID:\s*(.+)$/im);
  const messageId = m ? m[1].trim() : "";
  return { raw, messageId };
}

export async function sendMail(input: SendInput): Promise<SendResult> {
  // 1. Build MIME
  const fromHeader = input.fromName ? `"${input.fromName.replace(/"/g, "'")}" <${input.fromEmail}>` : input.fromEmail;
  const mailOpts: Mail.Options = {
    from: fromHeader,
    to: input.to,
    cc: input.cc || undefined,
    bcc: input.bcc || undefined,
    subject: input.subject,
    text: input.text,
    // v0.0.280 — optional HTML alternative. MailComposer emits a
    // multipart/alternative envelope with text/plain + text/html so
    // recipients see a rendered version when their client supports it,
    // falling back to the text part on text-only clients.
    ...(input.html ? { html: input.html } : {}),
  };
  if (input.inReplyTo) {
    mailOpts.inReplyTo = input.inReplyTo;
    mailOpts.references = input.references || input.inReplyTo;
  }
  if (input.attachments && input.attachments.length > 0) {
    mailOpts.attachments = input.attachments.map(a => ({
      filename: a.filename,
      content: a.content,
      contentType: a.contentType || "application/octet-stream",
    }));
  }

  let raw: Buffer, messageId: string;
  try {
    ({ raw, messageId } = await buildMime(mailOpts));
  } catch (e: unknown) {
    return { ok: false, error: `MIME build failed: ${e instanceof Error ? e.message : String(e)}` };
  }

  // v0.0.336 — the IMAP login (and folder list) for the Sent copy now
  // starts alongside the SMTP send instead of after it. Nothing is
  // appended until SMTP has accepted the mail; if SMTP fails the IMAP
  // session is simply closed. Timings go to the log per step.
  const t0 = Date.now();
  const ms = () => Date.now() - t0;
  const timing: string[] = [];
  const client = new ImapFlow({
    host: input.imap.host,
    port: input.imap.port,
    secure: true,
    auth: { user: input.imap.user, pass: input.imap.pass },
    logger: false,
    socketTimeout: 15_000,
  });
  const closeImap = () => { client.logout().catch(() => { /* ignore */ }); };
  const imapReady: Promise<{ ok: true; folder: string; allMailPath: string | null } | { ok: false; error: unknown }> = (async () => {
    await client.connect();
    let folder = input.sentFolder || "";
    let allMailPath: string | null = null;
    if (!folder) {
      const list = await client.list();
      folder = list.find(m => m.specialUse === "\\Sent")?.path || "Sent";
      // Detect Gmail's "All Mail" so we can re-anchor the DB row to the
      // canonical folder our sync targets. Without this the row lands
      // under [Gmail]/Sent Mail and the next sync's All Mail migration
      // block sweeps it out (it only keeps allMail + trash paths), so
      // sent mail vanished from the UI minutes after it was sent.
      allMailPath = list.find(m => m.specialUse === "\\All")?.path || null;
    }
    timing.push(`imap-ready=${ms()}`);
    return { ok: true as const, folder, allMailPath };
  })().catch(error => ({ ok: false as const, error }));
  const logTiming = () => console.log(`[send] ${timing.join(" ")} total=${ms()}ms`);

  // 2. Send via SMTP (raw)
  const smtp = nodemailer.createTransport({
    host: input.smtp.host,
    port: input.smtp.port,
    secure: input.smtp.port === 465,
    auth: { user: input.smtp.user, pass: input.smtp.pass },
    connectionTimeout: 15_000,
    socketTimeout: 30_000,
  });
  try {
    await smtp.sendMail({
      envelope: {
        from: input.fromEmail,
        to: [...splitAddresses(input.to), ...splitAddresses(input.cc), ...splitAddresses(input.bcc)],
      },
      raw,
    });
    timing.push(`smtp=${ms()}`);
  } catch (e: unknown) {
    imapReady.then(closeImap);
    return { ok: false, error: `SMTP: ${e instanceof Error ? e.message : String(e)}` };
  }

  // 3. APPEND to Sent (best-effort; message is already delivered).
  //    Folder path must match what sync.ts uses (SPECIAL-USE \\Sent) so the
  //    row we insert here dedups against the same row when sync later runs.
  //    iCloud calls it "Sent Messages"; generic IMAP typically "Sent".
  try {
    const ready = await imapReady;
    if (!ready.ok) throw ready.error;
    const { folder, allMailPath } = ready;
    const res = await client.append(folder, raw, ["\\Seen"]);
    timing.push(`append=${ms()}`);
    if (res && typeof res.uid === "number" && typeof res.uidValidity !== "undefined") {
      // Gmail: APPEND to Sent also makes the message appear in All Mail
      // (with the \Sent label, since they're the same mail under two
      // labels). Look up the All Mail UID by Message-ID so the DB row
      // points at the All Mail folder — our sync's canonical target —
      // and survives the migration sweep. Best-effort: if the search
      // doesn't land in time we fall back to the Sent uid; next sync
      // will eventually reconcile.
      if (allMailPath && messageId) {
        try {
          const lock = await client.getMailboxLock(allMailPath);
          let allMailUid: number | undefined;
          let allMailUidValidity: number | undefined;
          try {
            const mb = client.mailbox as { uidValidity: bigint | number };
            allMailUidValidity = Number(mb.uidValidity);
            const cleanMid = messageId.replace(/^<+|>+$/g, "");
            const matched = (await client.search({ header: { "Message-ID": cleanMid } }, { uid: true })) as number[] | false;
            if (matched && matched.length > 0) {
              allMailUid = matched[matched.length - 1];
            }
          } finally { lock.release(); }
          timing.push(`allmail=${ms()}`);
          if (typeof allMailUid === "number" && typeof allMailUidValidity === "number") {
            closeImap(); logTiming();
            return {
              ok: true, messageId,
              appended: { folder: allMailPath, uid: allMailUid, uidValidity: allMailUidValidity },
            };
          }
        } catch {
          /* fall through to Sent-folder reference below */
        }
      }
      closeImap(); logTiming();
      return {
        ok: true, messageId,
        appended: { folder, uid: res.uid, uidValidity: Number(res.uidValidity) },
      };
    }
    closeImap(); logTiming();
    // Server doesn't support UIDPLUS — skip DB insert; next sync will pick it up.
    return { ok: true, messageId, appended: null, warning: "Saved to Sent (no UIDPLUS — message will appear after next sync)" };
  } catch (e: unknown) {
    closeImap(); logTiming();
    return {
      ok: true, messageId, appended: null,
      warning: `Mail sent, but saving to Sent folder failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

export { splitAddresses };

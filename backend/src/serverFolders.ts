// v0.0.337 — keeping the mail server in step with Convooz's Deleted and
// Spam state, and erasing mail for good per the account's settings.
//
// Runs at the end of every sync, on the IMAP session the sync already has:
//   1. Deleted in Convooz but still in its old folder on the server (the
//      move in /delete failed, or the mail was deleted before moves
//      existed) → move it to the server's Trash.
//   2. Reported as spam but not in the server's spam folder → move it there.
//   3. In Trash longer than retention_deleted_days → erase it on the server
//      and drop the row.
//   4. In the spam folder longer than retention_spam_days → the same.
// v0.0.339 — before those: mail received from a spam contact becomes spam
// (contactSpam.ts), and mail that is no longer deleted but still sits in
// the server's spam folder (its contact's Spam was unticked) moves back
// to the inbox.
//
// Only rows Convooz knows are touched: other mail in the server's Trash or
// spam folder is left to the server. The clock for 3 and 4 starts when the
// mail reached that folder (flags.trashed_at, set by every move below and
// by the routes), falling back to deleted_at for older rows. A row whose
// move fails is marked (flags.server_move_failed_at) and not tried again,
// so a mail that is already gone on the server can't cost time every sync.
// Mails auto-purged by the 2000-mail cap are Convooz-only and never moved.
import type { ImapFlow, ListResponse } from "imapflow";
import type pg from "pg";
import { markSpamFromSpamContacts } from "./contactSpam.js";

export const MOVE_BATCH = 50;
export const ERASE_BATCH = 200;

/** The server's spam folder: SPECIAL-USE \Junk, else a folder named Junk or Spam. */
export function findJunk(mailboxes: ListResponse[]): ListResponse | undefined {
  return mailboxes.find(m => m.specialUse === "\\Junk")
    || mailboxes.find(m => /^(INBOX[./])?(junk|spam)$/i.test(m.path))
    || mailboxes.find(m => /^\[Gmail\]\/spam$/i.test(m.path));
}

type Row = { id: string; folder: string; uid: number; uidvalidity: string | null; message_id: string | null };
const ROW_COLS = "id, folder, uid, uidvalidity::text AS uidvalidity, message_id";
const mid = (s: string | null | undefined) => (s || "").trim().replace(/^<+|>+$/g, "").toLowerCase();

/**
 * Of the rows in the currently locked folder, the ones that really are
 * that mail on the server: same Message-ID at that UID. A row without a
 * Message-ID only counts when the folder's UIDVALIDITY still matches its
 * own. Guards against a stale row pointing at someone else's UID.
 */
async function verified(client: ImapFlow, rows: Row[]): Promise<{ ok: Row[]; absent: Row[] }> {
  const box = client.mailbox;
  const validity = box ? String(box.uidValidity ?? "") : "";
  const found = new Map<number, string>();
  for await (const msg of client.fetch(rows.map(r => Number(r.uid)).join(","), { uid: true, envelope: true }, { uid: true })) {
    found.set(Number(msg.uid), mid(msg.envelope?.messageId));
  }
  const ok: Row[] = [], absent: Row[] = [];
  for (const r of rows) {
    if (!found.has(Number(r.uid))) { absent.push(r); continue; }
    const there = found.get(Number(r.uid))!;
    if (r.message_id ? there === mid(r.message_id) : (r.uidvalidity === validity && validity !== "")) ok.push(r);
  }
  return { ok, absent };
}

/**
 * Move rows to `dest` on the server, folder by folder, and point each row
 * at its new folder / UID / UIDVALIDITY. Returns how many moved.
 */
export async function moveRows(client: ImapFlow, pool: pg.Pool, rows: Row[], dest: string): Promise<number> {
  const byFolder = new Map<string, Row[]>();
  for (const r of rows) byFolder.set(r.folder, [...(byFolder.get(r.folder) || []), r]);
  let moved = 0;
  for (const [folder, list] of byFolder) {
    const failed: string[] = [];
    try {
      const lock = await client.getMailboxLock(folder);
      try {
        const { ok } = await verified(client, list);
        const okIds = new Set(ok.map(r => r.id));
        failed.push(...list.filter(r => !okIds.has(r.id)).map(r => r.id));
        list.splice(0, list.length, ...ok);
        // (No early `continue` here: the failed rows still need marking below.)
        const res = list.length ? await client.messageMove(list.map(r => r.uid).join(","), dest, { uid: true }) : false;
        const map = res ? (res as { uidMap?: Map<number, number> }).uidMap : undefined;
        const validity = res ? (res as { uidValidity?: bigint | number }).uidValidity : undefined;
        for (const r of list) {
          const newUid = map?.get(Number(r.uid));
          if (typeof newUid === "number" && validity !== undefined) {
            await pool.query(
              `UPDATE messages
                  SET folder = $1, uid = $2, uidvalidity = $3,
                      flags = COALESCE(flags, '{}'::jsonb) || jsonb_build_object('trashed_at', now())
                WHERE id = $4`,
              [dest, newUid, validity.toString(), r.id],
            );
            moved++;
          } else {
            failed.push(r.id);
          }
        }
      } finally { lock.release(); }
    } catch (e) {
      console.warn(`[server-folders] move from ${folder} failed:`, e instanceof Error ? e.message : e);
      failed.push(...list.map(r => r.id));
    }
    if (failed.length) {
      await pool.query(
        `UPDATE messages SET flags = COALESCE(flags, '{}'::jsonb) || jsonb_build_object('server_move_failed_at', now())
          WHERE id = ANY($1::uuid[])`,
        [failed],
      );
    }
  }
  return moved;
}

/**
 * Erase rows in `folder` on the server — only those verified to be that
 * mail — then drop the rows that are gone there. A row whose UID no
 * longer exists in the folder is gone already and is dropped too; a row
 * whose UID now holds a different mail is left alone on both sides.
 */
async function eraseRows(client: ImapFlow, pool: pg.Pool, folder: string, rows: Row[]): Promise<number> {
  if (!rows.length) return 0;
  const lock = await client.getMailboxLock(folder);
  let gone: string[] = [];
  let mismatch: string[] = [];
  try {
    const { ok, absent } = await verified(client, rows);
    gone = absent.map(r => r.id);
    const okIds = new Set(ok.map(r => r.id));
    mismatch = rows.filter(r => !okIds.has(r.id) && !gone.includes(r.id)).map(r => r.id);
    if (ok.length) {
      const uids = ok.map(r => Number(r.uid)).join(",");
      await client.messageDelete(uids, { uid: true });
      const left = (await client.search({ uid: uids }, { uid: true })) || [];
      const still = new Set((left as number[]).map(Number));
      gone.push(...ok.filter(r => !still.has(Number(r.uid))).map(r => r.id));
    }
  } finally { lock.release(); }
  if (gone.length) await pool.query(`DELETE FROM messages WHERE id = ANY($1::uuid[])`, [gone]);
  // Another mail sits at that UID now: leave both, and don't look again.
  if (mismatch.length) {
    await pool.query(
      `UPDATE messages SET flags = COALESCE(flags, '{}'::jsonb) || jsonb_build_object('server_move_failed_at', now())
        WHERE id = ANY($1::uuid[])`,
      [mismatch],
    );
  }
  return gone.length;
}

/**
 * Move rows back to the inbox. On Gmail the mail then lives in All Mail,
 * the folder Convooz syncs: point the row there (found by Message-ID),
 * else the next sync would add it a second time.
 */
async function restoreRows(client: ImapFlow, pool: pg.Pool, rows: Row[], mailboxes: ListResponse[]): Promise<number> {
  const inbox = mailboxes.find(m => m.specialUse === "\\Inbox")?.path || "INBOX";
  const moved = await moveRows(client, pool, rows, inbox);
  const allMail = mailboxes.find(m => m.specialUse === "\\All");
  const ids = rows.map(r => r.id);
  await pool.query(
    `UPDATE messages SET flags = (COALESCE(flags, '{}'::jsonb) - 'trashed_at') WHERE id = ANY($1::uuid[]) AND folder = $2`,
    [ids, inbox],
  );
  if (!allMail || !moved) return moved;
  const back = (await pool.query<Row>(
    `SELECT ${ROW_COLS} FROM messages WHERE id = ANY($1::uuid[]) AND folder = $2 AND message_id IS NOT NULL`,
    [ids, inbox],
  )).rows;
  if (!back.length) return moved;
  const lock = await client.getMailboxLock(allMail.path);
  try {
    const box = client.mailbox;
    const validity = box ? String(box.uidValidity) : null;
    for (const r of back) {
      const hit = (await client.search({ header: { "message-id": r.message_id! } }, { uid: true })) || [];
      const uid = (hit as number[]).at(-1);
      if (uid && validity) {
        await pool.query(
          `UPDATE messages SET folder = $1, uid = $2, uidvalidity = $3 WHERE id = $4`,
          [allMail.path, uid, validity, r.id],
        );
      }
    }
  } finally { lock.release(); }
  return moved;
}

export async function tidyServerFolders(
  client: ImapFlow,
  pool: pg.Pool,
  acc: { id: string; retention_deleted_days: number | null; retention_spam_days: number | null },
  mailboxes: ListResponse[],
): Promise<void> {
  const trash = mailboxes.find(m => m.specialUse === "\\Trash");
  const junk = findJunk(mailboxes);
  const notPurged = `COALESCE((flags->>'auto_purged')::boolean, false) = false`;
  const notFailed = `flags->>'server_move_failed_at' IS NULL`;
  const since = `COALESCE((flags->>'trashed_at')::timestamptz, deleted_at)`;
  const done: string[] = [];

  const spammed = await markSpamFromSpamContacts(pool, acc.id);
  if (spammed) done.push(`new-spam=${spammed}`);
  if (junk) {
    const r = await pool.query<Row>(
      `SELECT ${ROW_COLS} FROM messages
        WHERE mail_account_id = $1 AND deleted_at IS NULL AND folder = $2 AND ${notPurged} AND ${notFailed}
        ORDER BY date DESC LIMIT ${MOVE_BATCH}`,
      [acc.id, junk.path],
    );
    if (r.rows.length) done.push(`to-inbox=${await restoreRows(client, pool, r.rows, mailboxes)}/${r.rows.length}`);
  }

  if (trash) {
    const r = await pool.query<Row>(
      `SELECT ${ROW_COLS} FROM messages
        WHERE mail_account_id = $1 AND deleted_at IS NOT NULL AND COALESCE(spam, false) = false
          AND folder <> $2 AND ${notPurged} AND ${notFailed}
        ORDER BY deleted_at DESC LIMIT ${MOVE_BATCH}`,
      [acc.id, trash.path],
    );
    if (r.rows.length) done.push(`to-trash=${await moveRows(client, pool, r.rows, trash.path)}/${r.rows.length}`);
  }
  if (junk) {
    const r = await pool.query<Row>(
      `SELECT ${ROW_COLS} FROM messages
        WHERE mail_account_id = $1 AND deleted_at IS NOT NULL AND spam = true
          AND folder <> $2 AND ${notPurged} AND ${notFailed}
        ORDER BY deleted_at DESC LIMIT ${MOVE_BATCH}`,
      [acc.id, junk.path],
    );
    if (r.rows.length) done.push(`to-spam=${await moveRows(client, pool, r.rows, junk.path)}/${r.rows.length}`);
  }
  const erase = async (label: string, folder: string, days: number, spamOnly: boolean) => {
    const r = await pool.query<Row>(
      `SELECT ${ROW_COLS} FROM messages
        WHERE mail_account_id = $1 AND folder = $2 AND deleted_at IS NOT NULL
          ${spamOnly ? "AND spam = true" : ""} AND ${notPurged} AND ${notFailed}
          AND ${since} < now() - make_interval(days => $3)
        ORDER BY ${since} LIMIT ${ERASE_BATCH}`,
      [acc.id, folder, days],
    );
    if (r.rows.length) done.push(`${label}=${await eraseRows(client, pool, folder, r.rows)}/${r.rows.length}`);
  };
  if (trash && acc.retention_deleted_days) await erase("erased-trash", trash.path, acc.retention_deleted_days, false);
  if (junk && acc.retention_spam_days) await erase("erased-spam", junk.path, acc.retention_spam_days, true);
  if (done.length) console.log(`[server-folders] ${acc.id}: ${done.join(" ")}`);
}

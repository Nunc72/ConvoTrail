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
import { ImapFlow, type ListResponse } from "imapflow";
import type pg from "pg";
import { markSpamFromSpamContacts } from "./contactSpam.js";
import { decrypt } from "./crypto.js";

export const MOVE_BATCH = 200;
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
 * Point moved rows at their new folder / UID in one statement. A sync
 * running at the same time may already have stored the moved mail as a
 * new row; that copy (same UID and Message-ID) goes first, or the unique
 * key on (account, folder, uid, uidvalidity) would refuse the update.
 */
async function repoint(pool: pg.Pool, done: { id: string; uid: number }[], dest: string, validity: string): Promise<void> {
  const args = [done.map(d => d.id), done.map(d => d.uid), dest, validity];
  const run = async () => {
    await pool.query(
      `DELETE FROM messages dup USING messages m, unnest($1::uuid[], $2::bigint[]) AS d(id, uid)
        WHERE m.id = d.id AND dup.id <> m.id AND dup.mail_account_id = m.mail_account_id
          AND dup.folder = $3 AND dup.uid = d.uid AND dup.uidvalidity = $4::bigint
          AND dup.message_id IS NOT DISTINCT FROM m.message_id`,
      args,
    );
    await pool.query(
      `UPDATE messages m
          SET folder = $3, uid = d.uid, uidvalidity = $4::bigint,
              flags = COALESCE(m.flags, '{}'::jsonb) || jsonb_build_object('trashed_at', now())
         FROM unnest($1::uuid[], $2::bigint[]) AS d(id, uid)
        WHERE m.id = d.id`,
      args,
    );
  };
  try {
    await run();
  } catch (e) {
    if ((e as { code?: string }).code !== "23505") throw e;
    await run(); // the sync stored a copy between the two statements
  }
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
        const done: { id: string; uid: number }[] = [];
        for (const r of list) {
          const newUid = map?.get(Number(r.uid));
          if (typeof newUid === "number" && validity !== undefined) done.push({ id: r.id, uid: newUid });
          else failed.push(r.id);
        }
        // From here on these are moved: a DB error below must not mark
        // them as failed moves.
        list.splice(0, list.length);
        if (done.length && validity !== undefined) {
          await repoint(pool, done, dest, validity.toString());
          moved += done.length;
        }
      } finally { lock.release(); }
    } catch (e) {
      console.warn(`[server-folders] move from ${folder} failed:`, e instanceof Error ? e.message : e);
      // A dropped connection says nothing about the mails: leave them
      // unmarked, so the next sync tries again.
      if (client.usable) failed.push(...list.map(r => r.id));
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
    `UPDATE messages SET flags = (COALESCE(flags, '{}'::jsonb) - 'trashed_at') - 'leaving_spam' WHERE id = ANY($1::uuid[]) AND folder = $2`,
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

const DELETE_BATCH = 100;
// Stay well under Fly's 60 s idle limit on a request.
const DELETE_BUDGET_MS = 40_000;

/**
 * v0.0.346 — delete mails by hand, one or hundreds. First all of them in
 * the DB, then to the server's Trash: one session per account, in
 * batches. What doesn't get moved in time (or because the server is
 * unreachable) is moved by the next syncs (tidyServerFolders).
 *
 * Archived mail (flags.auto_purged, beyond the 2000-mail cap) carries
 * deleted_at too, but isn't deleted. Before, deleting it was skipped as
 * "already deleted" and it came back at the next refresh. The flag goes,
 * so from here on it is an ordinary deleted mail.
 */
export async function deleteMessages(pool: pg.Pool, userId: string, ids: string[]): Promise<{ deleted: number; moved: number }> {
  const marked = (await pool.query<Row & { mail_account_id: string }>(
    `UPDATE messages
        SET deleted_at = now(),
            flags = (COALESCE(flags, '{}'::jsonb) - 'auto_purged') - 'server_move_failed_at'
      WHERE user_id = $1 AND id = ANY($2::uuid[])
        AND (deleted_at IS NULL OR COALESCE((flags->>'auto_purged')::boolean, false))
      RETURNING ${ROW_COLS}, mail_account_id`,
    [userId, ids],
  )).rows;
  if (!marked.length) return { deleted: 0, moved: 0 };

  const accounts = (await pool.query<{ id: string; imap_host: string | null; imap_port: number | null; imap_user: string | null; imap_cred_enc: Buffer | null }>(
    `SELECT id, imap_host, imap_port, imap_user, imap_cred_enc FROM mail_accounts WHERE id = ANY($1::uuid[])`,
    [[...new Set(marked.map(r => r.mail_account_id))]],
  )).rows;
  const until = Date.now() + DELETE_BUDGET_MS;
  const moved = await Promise.all(accounts.map(async acc => {
    if (!acc.imap_host || !acc.imap_port || !acc.imap_cred_enc) return 0;
    let client: ImapFlow | undefined;
    try {
      client = new ImapFlow({
        host: acc.imap_host, port: acc.imap_port, secure: true,
        auth: { user: acc.imap_user || "", pass: decrypt(acc.imap_cred_enc) },
        logger: false, socketTimeout: 20_000,
      });
      client.on("error", () => { /* a drop also rejects the running command */ });
      await client.connect();
      return await moveToTrash(client, pool, marked.filter(r => r.mail_account_id === acc.id), until);
    } catch (e) {
      console.warn(`[delete] ${acc.id}: move to Trash failed, next sync retries:`, e instanceof Error ? e.message : e);
      return 0;
    } finally {
      client?.logout().catch(() => { /* ignore */ });
    }
  }));
  const total = moved.reduce((x, y) => x + y, 0);
  if (marked.length > 1) console.log(`[delete] ${total}/${marked.length} moved to Trash`);
  return { deleted: marked.length, moved: total };
}

export async function moveToTrash(client: ImapFlow, pool: pg.Pool, rows: Row[], until: number): Promise<number> {
  const trash = (await client.list()).find(m => m.specialUse === "\\Trash");
  if (!trash) return 0;
  const todo = rows.filter(r => r.folder !== trash.path);
  let moved = 0;
  for (let i = 0; i < todo.length && client.usable && Date.now() < until; i += DELETE_BATCH) {
    moved += await moveRows(client, pool, todo.slice(i, i + DELETE_BATCH), trash.path);
  }
  return moved;
}

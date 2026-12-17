// v0.0.339 — a contact's Spam status.
//
// A contact is spam as soon as one of its mails is reported as spam (or
// the user ticks Spam on the contact card). Then every mail RECEIVED from
// it is spam: flagged spam + deleted, moved to the server's spam folder by
// the next sync and erased after the account's "Permanently erase spam
// messages" period (serverFolders.ts). Mail that arrives later from the
// contact gets the same treatment (markSpamFromSpamContacts, run by sync).
// Unticking Spam takes the label off all of the contact's remaining mail:
// it comes back as normal mail, and the next sync moves it back to the
// inbox on the server. Mail sent to the contact is never touched.
import type pg from "pg";

type Db = Pick<pg.Pool, "query"> | pg.PoolClient;

const FROM_CONTACT = `
  m.user_id = $1 AND EXISTS (
    SELECT 1 FROM contact_emails ce
     WHERE ce.contact_id = $2 AND LOWER(ce.email) = LOWER(m.from_email))`;

/** Turn a contact's Spam status on or off, and apply it to its received mail. */
export async function setContactSpam(db: Db, userId: string, contactId: string, on: boolean): Promise<number> {
  if (on) {
    await db.query(
      `UPDATE contacts SET is_muted = TRUE, mute_reason = 'spam' WHERE id = $1 AND user_id = $2`,
      [contactId, userId],
    );
    const r = await db.query(
      `UPDATE messages m
          SET spam = TRUE, deleted_at = COALESCE(m.deleted_at, now()),
              flags = (COALESCE(m.flags, '{}'::jsonb) - 'not_spam')
                      || CASE WHEN m.deleted_at IS NOT NULL THEN '{"deleted_before_spam": true}'::jsonb ELSE '{}'::jsonb END
        WHERE ${FROM_CONTACT} AND m.direction = 'in' AND COALESCE(m.spam, false) = false`,
      [userId, contactId],
    );
    return r.rowCount || 0;
  }
  await db.query(
    `UPDATE contacts SET is_muted = FALSE, mute_reason = NULL WHERE id = $1 AND user_id = $2`,
    [contactId, userId],
  );
  const r = await db.query(
    `UPDATE messages m
        SET spam = FALSE,
            -- Mail the user had deleted before it became spam stays
            -- deleted (the next sync moves it to the server's Trash).
            deleted_at = CASE WHEN m.flags ? 'deleted_before_spam' THEN m.deleted_at ELSE NULL END,
            flags = (((COALESCE(m.flags, '{}'::jsonb) - 'trashed_at') - 'server_move_failed_at') - 'not_spam') - 'deleted_before_spam'
      WHERE ${FROM_CONTACT} AND m.spam = true`,
    [userId, contactId],
  );
  return r.rowCount || 0;
}

/**
 * Mail received from a spam contact since the last sync becomes spam too.
 * A mail the user recovered by hand (flags.not_spam) is left alone.
 */
export async function markSpamFromSpamContacts(db: Db, accountId: string): Promise<number> {
  const r = await db.query(
    `UPDATE messages m
        SET spam = TRUE, deleted_at = COALESCE(m.deleted_at, now()),
            flags = COALESCE(m.flags, '{}'::jsonb)
                    || CASE WHEN m.deleted_at IS NOT NULL THEN '{"deleted_before_spam": true}'::jsonb ELSE '{}'::jsonb END
      WHERE m.mail_account_id = $1 AND m.direction = 'in'
        AND COALESCE(m.spam, false) = false AND m.flags->>'not_spam' IS NULL
        AND EXISTS (
          SELECT 1 FROM contact_emails ce JOIN contacts c ON c.id = ce.contact_id
           WHERE c.user_id = m.user_id AND c.mute_reason = 'spam'
             AND LOWER(ce.email) = LOWER(m.from_email))`,
    [accountId],
  );
  return r.rowCount || 0;
}

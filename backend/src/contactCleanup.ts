// Orphan-contact sweeper.
//
// A contact is an "orphan" when none of its emails can be matched against
// any messages row for the same user — neither as the message's
// from_email nor as any entry in the message's to_emails jsonb array.
// Mails living in the Trash folder (deleted_at IS NOT NULL) still count
// as "having a mail" because Convooz shows them in the Deleted tab; only
// when the underlying row is *gone* (permanent delete) does the contact
// truly lose its last association.
//
// We sweep at two trigger points (see callers):
//   • DELETE /mail-accounts/:id  — after the cascade wipes a whole
//     account's messages, contacts that had no activity in any other
//     account become orphans.
//   • sync.ts end of run         — the permanent-delete detection pass
//     hard-removes DB rows whose UIDs disappeared from IMAP (e.g. Gmail
//     auto-purged Trash at 30 days); contacts whose last message just
//     got swept get cleaned up here.
//
// We deliberately do NOT call this on Convooz soft-deletes — the mail
// still exists, so the contact should remain visible.
//
// v0.0.319: an address in one of the user's drafts counts too. Saving a
// draft to a new address creates its contact before any mail exists;
// once the draft is sent or deleted the normal rule applies again.
import { requirePool } from "./db.js";

export async function cleanupOrphanContacts(userId: string): Promise<number> {
  const pool = requirePool();
  // v0.0.335: the set of addresses in use is built once per user and
  // each contact is checked against it. The old form re-scanned every
  // message (and its to_emails) per contact: 7–12 s on Rik's mailbox,
  // run by every account at the end of each sync. Same result — checked
  // against the old query on production and on 400 random test cases.
  const r = await pool.query(
    `WITH used AS (
      SELECT LOWER(m.from_email) AS e FROM messages m
       WHERE m.user_id = $1 AND m.from_email IS NOT NULL
      UNION
      SELECT LOWER(te->>'email') FROM messages m
       CROSS JOIN LATERAL jsonb_array_elements(COALESCE(m.to_emails, '[]'::jsonb)) te
       WHERE m.user_id = $1
      UNION
      SELECT LOWER(btrim(de->>'email')) FROM drafts d
       CROSS JOIN LATERAL jsonb_array_elements(
                COALESCE(d.to_emails, '[]'::jsonb)
             || COALESCE(d.cc_emails, '[]'::jsonb)
             || COALESCE(d.bcc_emails, '[]'::jsonb)) de
       WHERE d.user_id = $1
    )
    DELETE FROM contacts c
     WHERE c.user_id = $1
       AND NOT EXISTS (
         SELECT 1
           FROM contact_emails ce
           JOIN used u ON u.e = LOWER(ce.email)
          WHERE ce.contact_id = c.id
       )`,
    [userId],
  );
  return r.rowCount ?? 0;
}

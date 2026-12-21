// v0.0.343 — the search box's query as separate words. A mail matches
// when EVERY word occurs somewhere in it (any order, any part of a word),
// so "oxilion limiet", "oxil limi" and "xilio miet" all find the same
// mail. Words in double quotes (straight or the iPhone's curly ones) stay
// together as one exact phrase. Same rules as parseSearchTerms() in
// index.html.
const QUOTE = `"\u201c\u201d\u201e`;
const TERM_RE = new RegExp(`[${QUOTE}]([^${QUOTE}]*)[${QUOTE}]?|([^\\s${QUOTE}]+)`, "g");

export const MAX_TERMS = 10;

export function searchTerms(q: string): string[] {
  const terms: string[] = [];
  for (const m of (q || "").matchAll(TERM_RE)) {
    const t = (m[1] !== undefined ? m[1] : m[2]).replace(/\s+/g, " ").trim().toLowerCase();
    if (t && !terms.includes(t)) terms.push(t);
  }
  return terms.slice(0, MAX_TERMS);
}

// A term as an ILIKE pattern "%term%", with ILIKE's own wildcards (% and
// _) and its escape character taken literally.
export function ilikeContains(term: string): string {
  return `%${term.replace(/[\\%_]/g, c => "\\" + c)}%`;
}

// The WHERE part of /search on `messages` for `count` words, whose ILIKE
// patterns are the parameters $first, $first+1, … Every word must match
// one of the scope's fields (the search box's pulldown: All / From / To /
// CC / BCC / Subject / Tag, as the FE's msgMatchesSearch). Recipients are
// matched per element — a text match on the to_emails JSON would also hit
// its keys ("role", "email") for short words.
export function messageSearchWhere(count: number, scope: string | undefined, first: number): string {
  const recipient = (role: "to" | "cc" | "bcc" | null, p: string) =>
    `EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(to_emails, '[]'::jsonb)) e
              WHERE ${role ? `COALESCE(e->>'role', 'to') = '${role}' AND ` : ""}(e->>'email' ILIKE ${p} OR e->>'name' ILIKE ${p}))`;
  const tagMatch = (p: string) =>
    `EXISTS (SELECT 1 FROM message_tags mt JOIN tags t ON t.id = mt.tag_id
              WHERE mt.message_id = messages.id AND t.name ILIKE ${p})`;
  const scopeWhere: Record<string, (p: string) => string> = {
    from: p => `(from_email ILIKE ${p} OR from_name ILIKE ${p})`,
    to: p => recipient("to", p),
    cc: p => recipient("cc", p),
    bcc: p => recipient("bcc", p),
    subject: p => `subject ILIKE ${p}`,
    tag: tagMatch,
  };
  const allFields = (p: string) =>
    `(subject ILIKE ${p} OR body_text ILIKE ${p} OR from_email ILIKE ${p} OR from_name ILIKE ${p}
      OR ${recipient(null, p)} OR ${tagMatch(p)})`;
  const termWhere = scopeWhere[scope || ""] ?? allFields;
  return Array.from({ length: count }, (_, i) => termWhere(`$${first + i}`)).join("\n            AND ");
}

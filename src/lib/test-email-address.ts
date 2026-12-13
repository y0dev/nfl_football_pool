// Recognizes placeholder / test email addresses that must never receive real mail.
//
// Blocked:
//   - reserved TLDs (RFC 2606 / RFC 6761): *.test, *.example, *.invalid, *.localhost, plus *.local
//   - any domain whose first label is "example" or "test": example.com, example.org,
//     test.com, test.co.uk, ...
//   - a bare "@test" / "@example" / "@localhost" with no TLD
//
// No imports, so it can be unit-tested directly and reused anywhere.

const RESERVED_TLDS = new Set(['test', 'example', 'invalid', 'localhost', 'local']);
const PLACEHOLDER_FIRST_LABELS = new Set(['example', 'test']);

export function isTestEmailAddress(address: string): boolean {
  const trimmed = address.trim().toLowerCase();
  // Accept "Name <user@domain>" as well as a bare address.
  const bare = trimmed.match(/<([^>]+)>/)?.[1] ?? trimmed;
  const at = bare.lastIndexOf('@');
  if (at === -1) return false;
  const domain = bare.slice(at + 1).replace(/\.$/, '');
  if (!domain) return false;

  const labels = domain.split('.');
  return RESERVED_TLDS.has(labels[labels.length - 1]) || PLACEHOLDER_FIRST_LABELS.has(labels[0]);
}

/** Splits a comma/semicolon-separated recipient list into real and test addresses. */
export function partitionRecipients(to: string): { allowed: string[]; blocked: string[] } {
  const allowed: string[] = [];
  const blocked: string[] = [];
  for (const raw of to.split(/[,;]/)) {
    const address = raw.trim();
    if (!address) continue;
    (isTestEmailAddress(address) ? blocked : allowed).push(address);
  }
  return { allowed, blocked };
}

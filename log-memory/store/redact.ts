/**
 * §8.3 — redaction of the *index copy* only. `blocks.text` is masked at index time;
 * `log_read` returns the JSONL verbatim because an explicit read is deliberate, and
 * `pins.body` is never redacted (a pin may legitimately quote a secret).
 *
 * The signature is frozen: `store/parse.ts` imports it and no other function exists.
 */

const PEM_HEADER = '-----BEGIN[ A-Z0-9]*PRIVATE KEY-----'
const PEM_END = '-----END[ A-Z0-9]*PRIVATE KEY-----'

/**
 * One alternation, one left-to-right pass, so no rule can eat text another rule already
 * masked. Order is load-bearing: the PEM block precedes its own header-only fallback, and
 * every fixed-shape token precedes `hex-blob`, so a hex-shaped PEM body or key is masked
 * under the more specific kind. All shapes are case-sensitive, and each match covers only
 * the secret, so surrounding prose survives and the index stays searchable.
 *
 * The PEM body cannot cross another BEGIN header. That guard is what keeps a header with
 * no matching END linear — the scan stops at the next header instead of re-reading to EOF
 * from every header in a header-flooded file — while still covering bodies of any size.
 */
const SECRET_RE = new RegExp(
    [
        `${PEM_HEADER}(?:(?!-----BEGIN)[\\s\\S])*?${PEM_END}`,
        PEM_HEADER,
        'sk-[A-Za-z0-9]{20,}',
        'gh[pousr]_[A-Za-z0-9]{20,}',
        'AKIA[0-9A-Z]{16}',
        'xox[abp]-[A-Za-z0-9-]{10,}',
        // Lookarounds instead of \b: a 64-hex run that is the tail of a longer identifier
        // must survive, and \b alone would still fire on a mid-run start.
        '(?<!\\w)[0-9a-fA-F]{64,}(?!\\w)',
    ].join('|'),
    'g'
)

function kindOf(match: string): string {
    if (match.startsWith('-----BEGIN')) return 'pem'
    if (match.startsWith('sk-')) return 'sk-key'
    if (match.startsWith('gh')) return 'github-token'
    if (match.startsWith('AKIA')) return 'aws-key'
    if (match.startsWith('xox')) return 'slack-token'
    return 'hex-blob'
}

export function redactSecrets(text: string): string {
    if (text.length === 0) return text
    // The shared /g regex is only ever handed to replace(), which resets lastIndex itself;
    // the explicit reset keeps that invariant independent of who calls next.
    SECRET_RE.lastIndex = 0
    return text.replace(SECRET_RE, match => `[REDACTED:${kindOf(match)}]`)
}

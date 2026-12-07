import assert from 'node:assert/strict'
import { test } from 'node:test'
import { redactSecrets } from './redact.ts'

// All fixtures are invented; nothing here is a live credential.
const HEX64 = '0123456789abcdef'.repeat(4)
const SK_KEY = 'sk-localfake0123456789abcdef'
const GITHUB_TOKEN = 'ghp_fakefakefakefakefake1234'
const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE'
const SLACK_TOKEN = 'xoxb-1234567890-fakefakefake'
const PEM_BLOCK = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEAfakefakefakefakefakefakefakefakefakefakefakefake',
    '-----END RSA PRIVATE KEY-----',
].join('\n')

test('masks an sk- key', () => {
    assert.equal(redactSecrets(`openai_key: ${SK_KEY}\n`), 'openai_key: [REDACTED:sk-key]\n')
})

test('masks a github token', () => {
    assert.equal(redactSecrets(`GH=${GITHUB_TOKEN}`), 'GH=[REDACTED:github-token]')
})

test('masks an aws access key id', () => {
    assert.equal(
        redactSecrets(`aws_access_key_id = ${AWS_KEY}`),
        'aws_access_key_id = [REDACTED:aws-key]'
    )
})

test('masks a slack token', () => {
    assert.equal(redactSecrets(`slack ${SLACK_TOKEN} ok`), 'slack [REDACTED:slack-token] ok')
})

test('masks a whole pem block, body included', () => {
    assert.equal(redactSecrets(PEM_BLOCK), '[REDACTED:pem]')
    assert.equal(redactSecrets(`before\n${PEM_BLOCK}\nafter`), 'before\n[REDACTED:pem]\nafter')
})

test('masks every private-key pem variant header', () => {
    for (const label of ['PRIVATE KEY', 'EC PRIVATE KEY', 'OPENSSH PRIVATE KEY']) {
        const block = `-----BEGIN ${label}-----\nZmFrZWJvZHk=\n-----END ${label}-----`
        assert.equal(redactSecrets(block), '[REDACTED:pem]')
    }
})

test('masks a pem header whose block never ends', () => {
    assert.equal(
        redactSecrets('-----BEGIN OPENSSH PRIVATE KEY-----\nZmFrZWJvZHk='),
        '[REDACTED:pem]\nZmFrZWJvZHk='
    )
})

test('masks a body larger than any fixed bound', () => {
    const big = `-----BEGIN RSA PRIVATE KEY-----\n${'A'.repeat(20_000)}\n-----END RSA PRIVATE KEY-----`
    assert.equal(redactSecrets(big), '[REDACTED:pem]')
})

test('an unterminated header does not swallow a following key block', () => {
    const text =
        '-----BEGIN SSH2 ENCRYPTED PRIVATE KEY-----\nmeta\n' +
        '-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----'
    assert.equal(redactSecrets(text), '[REDACTED:pem]\nmeta\n[REDACTED:pem]')
})

test('masks a 64-char hex blob', () => {
    assert.equal(redactSecrets(`digest: ${HEX64} end`), 'digest: [REDACTED:hex-blob] end')
})

test('masks a longer-than-48 hex run in full', () => {
    const hex96 = 'abcdef0123456789'.repeat(6)
    assert.equal(redactSecrets(hex96), '[REDACTED:hex-blob]')
})

test('leaves a 40-char git sha untouched', () => {
    const sha = 'da39a3ee5e6b4b0d3255bfef95601890afd80709'
    assert.equal(redactSecrets(`commit ${sha}`), `commit ${sha}`)
})

test('leaves a 63-char hex run untouched', () => {
    const hex63 = `${'0123456789abcdef'.repeat(3)}0123456789abcde`
    assert.equal(redactSecrets(`h=${hex63}`), `h=${hex63}`)
})

test('leaves a 64-char hex run embedded in a longer identifier untouched', () => {
    for (const token of [`x${HEX64}`, `${HEX64}z`, `token_${HEX64}`, `${HEX64}_suffix`]) {
        assert.equal(redactSecrets(`id ${token} end`), `id ${token} end`)
    }
})

test('leaves a short sk- prefix untouched', () => {
    const short = `sk-${'a'.repeat(19)}`
    assert.equal(redactSecrets(`hint ${short}`), `hint ${short}`)
})

test('leaves prose that merely mentions AKIA untouched', () => {
    const prose = 'The AKIA prefix is reserved for AWS access key ids.'
    assert.equal(redactSecrets(prose), prose)
    assert.equal(redactSecrets('AKIA123 is too short'), 'AKIA123 is too short')
    assert.equal(
        redactSecrets('akiaiosfodnn7example is lowercase'),
        'akiaiosfodnn7example is lowercase'
    )
})

test('leaves urls and paths untouched', () => {
    const url = 'https://example.com/path/to/page?q=1&sk=2#frag'
    const path = '/home/ubuntu/code/pi-extensions/log-memory/store/redact.ts'
    assert.equal(redactSecrets(`${url} ${path}`), `${url} ${path}`)
})

test('masks multiple secrets in one string and keeps the prose between them', () => {
    const text = `key ${SK_KEY}, aws ${AWS_KEY}, gh ${GITHUB_TOKEN}, slack ${SLACK_TOKEN}, hex ${HEX64}`
    const expected =
        'key [REDACTED:sk-key], aws [REDACTED:aws-key], gh [REDACTED:github-token], ' +
        'slack [REDACTED:slack-token], hex [REDACTED:hex-blob]'
    assert.equal(redactSecrets(text), expected)
})

test('masks secrets at string start, at string end, and beside punctuation', () => {
    assert.equal(redactSecrets(SK_KEY), '[REDACTED:sk-key]')
    assert.equal(redactSecrets(`(${AWS_KEY})`), '([REDACTED:aws-key])')
    assert.equal(redactSecrets(`"${GITHUB_TOKEN}"`), '"[REDACTED:github-token]"')
    assert.equal(redactSecrets(`${SLACK_TOKEN},`), '[REDACTED:slack-token],')
    assert.equal(redactSecrets(`.${HEX64}.`), '.[REDACTED:hex-blob].')
})

test('is idempotent', () => {
    const text = [
        `key ${SK_KEY}`,
        `aws ${AWS_KEY}`,
        `gh ${GITHUB_TOKEN}`,
        `slack ${SLACK_TOKEN}`,
        `hex ${HEX64}`,
        PEM_BLOCK,
    ].join('\n')
    const once = redactSecrets(text)
    assert.equal(redactSecrets(once), once)
})

test('handles empty input', () => {
    assert.equal(redactSecrets(''), '')
})

test('repeated calls are independent (no regex state leaking across calls)', () => {
    const text = `${SK_KEY} and ${SK_KEY}`
    for (let i = 0; i < 3; i++) {
        assert.equal(redactSecrets(text), '[REDACTED:sk-key] and [REDACTED:sk-key]')
    }
    assert.equal(redactSecrets('no secrets here'), 'no secrets here')
})

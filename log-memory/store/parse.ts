/**
 * §4 — one JSONL line to zero or more `blocks` rows.
 *
 * The enum table in §4 was measured against the corpus, not invented, so this
 * file follows it literally:
 *
 * | entry                         | rows                                            |
 * |-------------------------------|-------------------------------------------------|
 * | `message` role `system`       | none, ever — the prompt lives in `sections` (§7) |
 * | `message` user                | one per text block                              |
 * | `message` assistant           | one per text / thinking / toolCall block        |
 * | `message` toolResult          | one per text block (`kind='text'`, no separate kind) |
 * | `compaction`, `branch*`       | one summary row                                 |
 * | `custom`                      | one, only when `data.content` is a string       |
 * | `context_edit`                | none — the corpus only has `replacement: null`  |
 * | everything else               | none (`session`, `session_info`, `model_change`, …) |
 *
 * Images and empty content produce no row. Text is redacted here, at index
 * time, so the index copy can never surface a secret an accidental search would
 * not have surfaced otherwise (§8.3); the JSONL and `log_read` stay verbatim.
 *
 * `parseEntry` is pure and DB-free so the mapping is testable on its own; the
 * session id is supplied by the caller at insert time.
 */

import { redactSecrets } from './redact.ts'

/** §4's `blocks.role` enum. `toolResult` has no kind of its own. */
export type BlockRole = 'user' | 'assistant' | 'toolResult' | 'compaction' | 'custom'
export type BlockKind = 'text' | 'thinking' | 'toolCall' | 'summary'

export interface ParsedBlock {
    /** 0-based line index in the file; the header is 0, so `seq` matches the cursor. */
    seq: number
    /** Content-block index inside the entry; skipped blocks still consume a slot. */
    blk: number
    entry_id: string | null
    role: BlockRole
    kind: BlockKind
    tool: string | null
    /** The entry's ISO timestamp; `''` when the entry carries none. */
    ts: string
    model: string | null
    /** Redacted index copy — never the raw JSONL text. */
    text: string
}

export interface ParseResult {
    blocks: ParsedBlock[]
    /** `1` when the entry is a system message with a non-empty `sections` map (§7). */
    sections: number
}

const EMPTY: ParseResult = { blocks: [], sections: 0 }

type Json = Record<string, unknown>

export function parseEntry(entry: unknown, seq: number): ParseResult {
    if (!isRecord(entry)) return EMPTY
    switch (entry.type) {
        case 'message':
            return parseMessage(entry, seq)
        // `branch` is what §4 names; the host writes `branch_summary`. Both map to the
        // same row, because either is a consolidated narrative of the log.
        case 'compaction':
        case 'branch':
        case 'branch_summary':
            return parseSummary(entry, seq)
        case 'custom':
            return parseCustom(entry, seq)
        default:
            return EMPTY
    }
}

function parseMessage(entry: Json, seq: number): ParseResult {
    const message = isRecord(entry.message) ? entry.message : {}
    const role = message.role
    const ts = entryTimestamp(entry, message)
    const entryId = stringOrNull(entry.id)

    if (role === 'system') {
        // `content` is `""` on every measured system message and the prompt is in
        // `sections`, which is never indexed: feeding the injected block back into
        // search is exactly the regression §7's tripwire watches for.
        const sections = isRecord(message.sections) ? Object.keys(message.sections).length : 0
        return { blocks: [], sections: sections > 0 ? 1 : 0 }
    }
    if (role !== 'user' && role !== 'assistant' && role !== 'toolResult') return EMPTY

    const rowRole: BlockRole = role
    const model = typeof message.model === 'string' ? message.model : null
    const toolName = typeof message.toolName === 'string' ? message.toolName : null
    const blocks: ParsedBlock[] = []
    const content = message.content

    if (typeof content === 'string') {
        // Both `UserMessage` and `SystemMessage` allow a bare string. A system
        // message never reaches this branch.
        pushText(blocks, seq, 0, entryId, rowRole, 'text', null, ts, model, content)
    } else if (Array.isArray(content)) {
        content.forEach((block, blk) => {
            if (!isRecord(block)) return
            const type = block.type
            if (type === 'text' && typeof block.text === 'string') {
                pushText(
                    blocks,
                    seq,
                    blk,
                    entryId,
                    rowRole,
                    'text',
                    toolName,
                    ts,
                    model,
                    block.text
                )
            } else if (type === 'thinking' && rowRole === 'assistant') {
                if (typeof block.thinking !== 'string') return
                pushText(
                    blocks,
                    seq,
                    blk,
                    entryId,
                    rowRole,
                    'thinking',
                    null,
                    ts,
                    model,
                    block.thinking
                )
            } else if (type === 'toolCall' && rowRole === 'assistant') {
                // Arguments are the searchable part of a tool call; the name goes in
                // `tool` so `log_search(tool:)` works without parsing the text.
                const name = typeof block.name === 'string' ? block.name : null
                const text = serialiseArguments(block.arguments)
                blocks.push({
                    seq,
                    blk,
                    entry_id: entryId,
                    role: rowRole,
                    kind: 'toolCall',
                    tool: name,
                    ts,
                    model,
                    text: redactSecrets(text),
                })
            }
            // `image` blocks carry base64 payloads: no row, by §5.3.
        })
    }
    return { blocks, sections: 0 }
}

function parseSummary(entry: Json, seq: number): ParseResult {
    const summary = entry.summary
    if (typeof summary !== 'string' || summary.length === 0) return EMPTY
    return {
        blocks: [
            {
                seq,
                blk: 0,
                entry_id: stringOrNull(entry.id),
                role: 'compaction',
                kind: 'summary',
                tool: null,
                ts: entryTimestamp(entry, null),
                model: null,
                text: redactSecrets(summary),
            },
        ],
        sections: 0,
    }
}

function parseCustom(entry: Json, seq: number): ParseResult {
    const data = isRecord(entry.data) ? entry.data : {}
    // 7 of the 10 measured custom entries carry only `targetId`; they are state
    // markers, not content, so they produce nothing.
    if (typeof data.content !== 'string' || data.content.length === 0) return EMPTY
    return {
        blocks: [
            {
                seq,
                blk: 0,
                entry_id: stringOrNull(entry.id),
                role: 'custom',
                kind: 'text',
                tool: null,
                ts: entryTimestamp(entry, null),
                model: null,
                text: redactSecrets(data.content),
            },
        ],
        sections: 0,
    }
}

function pushText(
    blocks: ParsedBlock[],
    seq: number,
    blk: number,
    entryId: string | null,
    role: BlockRole,
    kind: BlockKind,
    tool: string | null,
    ts: string,
    model: string | null,
    raw: string
): void {
    if (raw.length === 0) return
    blocks.push({
        seq,
        blk,
        entry_id: entryId,
        role,
        kind,
        tool,
        ts,
        model,
        text: redactSecrets(raw),
    })
}

function entryTimestamp(entry: Json, message: Json | null): string {
    if (typeof entry.timestamp === 'string') return entry.timestamp
    const ms = message?.timestamp
    if (typeof ms === 'number' && Number.isFinite(ms)) return new Date(ms).toISOString()
    return ''
}

function serialiseArguments(value: unknown): string {
    if (value === undefined || value === null) return ''
    try {
        return JSON.stringify(value) ?? ''
    } catch {
        // A cyclic `arguments` value cannot reach the file (it was serialised by pi
        // to get here), but a hand-edited fixture can: an empty row beats a throw.
        return ''
    }
}

function stringOrNull(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null
}

function isRecord(value: unknown): value is Json {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

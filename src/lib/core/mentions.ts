import type { MaterialCode } from './contract.js'

export interface FileMentionCandidate {
  readonly start: number
  readonly end: number
  readonly path: string
  readonly quoted: boolean
}

export interface ResolvedFileMention {
  readonly start: number
  readonly end: number
  readonly code: MaterialCode
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/u
const SESSION_LINK = /^@\[[^\]\n]+\]\(dsh-session:[^)\s]+\)/u
const TRAILING_PUNCTUATION = /[,.;:!?)\]}>，。、；：！？）》】」』]+$/u
const CLAUSE_PUNCTUATION = /[,;:!?)\]}>，。、；：！？）》】」』]/u

function isDirectoryMention(path: string): boolean {
  return path.endsWith('/') || path.endsWith('\\')
}

/**
 * Scan DSH `@path` and `@"path with spaces"` file mentions in submitted text.
 * Matches `@deepseek-ai/dsh-file-reference/grammar.ts` boundary and quoting rules,
 * skipping email tokens, session links, and trailing-slash directory mentions.
 */
export function scanFileMentions(text: string): FileMentionCandidate[] {
  const candidates: FileMentionCandidate[] = []
  let cursor = 0
  while (cursor < text.length) {
    const at = text.indexOf('@', cursor)
    if (at < 0) break
    if (at > 0 && !/\s/u.test(text[at - 1]!)) {
      cursor = at + 1
      continue
    }
    const rest = text.slice(at)
    const sessionMatch = SESSION_LINK.exec(rest)
    if (sessionMatch) {
      cursor = at + sessionMatch[0].length
      continue
    }
    if (text[at + 1] === '"') {
      let close = at + 2
      while (close < text.length && text[close] !== '"' && text[close] !== '\n' && text[close] !== '\r') {
        close++
      }
      if (close >= text.length || text[close] !== '"') {
        cursor = at + 2
        continue
      }
      const path = text.slice(at + 2, close)
      if (path.length > 0 && !CONTROL_CHARS.test(path) && !isDirectoryMention(path)) {
        candidates.push({ start: at, end: close + 1, path, quoted: true })
      }
      cursor = close + 1
      continue
    }
    const tokenMatch = /^[^\s]+/u.exec(text.slice(at + 1))
    if (!tokenMatch) {
      cursor = at + 1
      continue
    }
    const path = tokenMatch[0]
    if (!CONTROL_CHARS.test(path) && !isDirectoryMention(path)) {
      candidates.push({ start: at, end: at + 1 + path.length, path, quoted: false })
    }
    cursor = at + 1 + path.length
  }
  return candidates
}

/** Strip trailing sentence/bracket punctuation from an unquoted file mention path. */
export function trimTrailingMentionPunctuation(path: string): string {
  const trimmed = path.replace(TRAILING_PUNCTUATION, '')
  if (!trimmed || isDirectoryMention(trimmed)) return ''
  return trimmed
}

/**
 * Candidate shorter paths for an unquoted `@file` token when the raw token
 * includes trailing or inline sentence punctuation (e.g. `@b.md，check`).
 */
export function mentionFallbackPaths(path: string): string[] {
  const out: string[] = []
  const trailing = trimTrailingMentionPunctuation(path)
  if (trailing && trailing !== path) out.push(trailing)
  const sep = CLAUSE_PUNCTUATION.exec(path)
  if (sep && sep.index > 0) {
    const prefix = path.slice(0, sep.index)
    if (prefix && !isDirectoryMention(prefix) && !out.includes(prefix)) out.push(prefix)
  }
  return out
}

function stripMentionsFromSlice(
  text: string,
  start: number,
  end: number,
  mentions: readonly { readonly start: number; readonly end: number }[],
): string {
  let out = ''
  let pos = start
  for (const m of mentions) {
    if (m.end <= start || m.start >= end) continue
    const s = Math.max(start, m.start)
    const e = Math.min(end, m.end)
    if (s > pos) out += text.slice(pos, s)
    pos = e
  }
  if (pos < end) out += text.slice(pos, end)
  return out
}

function processLine(line: string, lineStart: number, mentions: readonly ResolvedFileMention[]): { text: string; hadMentions: boolean } {
  const local = mentions.filter((m) => m.start >= lineStart && m.end <= lineStart + line.length)
  if (local.length === 0) return { text: line, hadMentions: false }

  let result = ''
  let cursor = 0
  let droppedAny = false

  for (const mention of local) {
    const ls = mention.start - lineStart
    const le = mention.end - lineStart
    const prefix = line.slice(cursor, ls)
    const textBefore = stripMentionsFromSlice(line, 0, ls, local)
    const hasBefore = textBefore.trim().length > 0
    const charBefore = ls > 0 ? line[ls - 1]! : ''
    const charAfter = le < line.length ? line[le]! : ''
    const attachedBefore = charBefore !== '' && !/\s/u.test(charBefore)
    const attachedAfter = charAfter !== '' && !/\s/u.test(charAfter)

    const standalone = !hasBefore && !attachedBefore && !attachedAfter
    result += prefix
    if (standalone) {
      droppedAny = true
    } else {
      result += mention.code
    }
    cursor = le
  }
  result += line.slice(cursor)

  if (droppedAny) {
    result = result.replace(/[ \t]{2,}/g, ' ').trim()
  }
  return { text: result, hadMentions: true }
}

/**
 * Strip standalone resolved file mentions and replace inline references with their
 * short material codes (`M1`, `M2`, ...). Returns `''` when only mentions were sent.
 */
export function applyResolvedMentions(text: string, mentions: readonly ResolvedFileMention[]): string {
  if (mentions.length === 0) return text
  const sorted = [...mentions].sort((a, b) => a.start - b.start)
  if (stripMentionsFromSlice(text, 0, text.length, sorted).trim() === '') return ''

  const lines: { text: string; hadMentions: boolean }[] = []
  let offset = 0
  while (offset <= text.length) {
    const nl = text.indexOf('\n', offset)
    const end = nl < 0 ? text.length : nl
    const rawLine = text.slice(offset, end)
    const cr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    lines.push(processLine(cr, offset, sorted))
    if (nl < 0) break
    offset = nl + 1
  }

  // Drop empty lines created by removing standalone mentions at the edges or in blocks.
  const compacted: string[] = []
  for (const entry of lines) {
    if (entry.hadMentions && entry.text === '') continue
    compacted.push(entry.text)
  }
  while (compacted.length > 0 && compacted[0]!.trim() === '') compacted.shift()
  while (compacted.length > 0 && compacted[compacted.length - 1]!.trim() === '') compacted.pop()
  return compacted.join('\n')
}

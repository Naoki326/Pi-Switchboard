export interface PatchLine {
  op: ' ' | '+' | '-'
  before?: number
  after?: number
  text: string
  note?: string
}

interface Hunk {
  header: string
  lines: PatchLine[]
}

// The patch belongs to one file. Only hunk bodies contain numbered lines;
// e.g. +++ can be either a filename header or an insertion of text starting ++.
export function parsePatch(patch: string) {
  const hunks: Hunk[] = []
  const metadata: string[] = []
  let hunk: Hunk | undefined
  let before = 0, after = 0, added = 0, deleted = 0, lastNumber = 0
  const rows = patch.split(/\r?\n/)
  if (rows.at(-1) === '') rows.pop()
  for (const row of rows) {
    // Git may emit deletion and creation sections for a file type change.
    if (row.startsWith('diff --git ')) {
      hunk = undefined
      continue
    }
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)
    if (header) {
      before = Number(header[1])
      after = Number(header[2])
      hunk = { header: row, lines: [] }
      hunks.push(hunk)
      continue
    }
    if (!hunk) {
      if (row && !/^(index |--- |\+\+\+ )/.test(row)) metadata.push(row)
      continue
    }
    if (row.startsWith('\\')) {
      const previous = hunk.lines.at(-1)
      if (previous) previous.note = row
      continue
    }
    const op = row[0] || ' ' // diff.suppressBlankEmpty can omit the context space.
    if (op !== '+' && op !== '-' && op !== ' ') continue
    const line: PatchLine = { op, text: row.slice(1) }
    if (op !== '+') line.before = before++
    if (op !== '-') line.after = after++
    if (op === '+') added++
    if (op === '-') deleted++
    hunk.lines.push(line)
    lastNumber = Math.max(lastNumber, before - 1, after - 1)
  }
  return { hunks, metadata, added, deleted, digits: Math.max(2, String(lastNumber).length) }
}

type Pair = [PatchLine | undefined, PatchLine | undefined]

// Pair replacements within one uninterrupted change, never across context or hunks.
export function alignLines(lines: PatchLine[]) {
  const pairs: Pair[] = []
  const left: PatchLine[] = [], right: PatchLine[] = []
  function flush() {
    for (let i = 0; i < Math.max(left.length, right.length); i++) pairs.push([left[i], right[i]])
    left.length = right.length = 0
  }
  for (const line of lines) {
    if (line.op === ' ') {
      flush()
      pairs.push([line, line])
    } else if (line.op === '-') left.push(line)
    else right.push(line)
  }
  flush()
  return pairs
}

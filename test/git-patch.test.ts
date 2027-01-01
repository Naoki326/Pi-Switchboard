import assert from 'node:assert/strict'
import test from 'node:test'
import { alignLines, parsePatch } from '../web/git/patch.ts'

test('number only hunk bodies and reset both offsets for each hunk', () => {
  const diff = parsePatch(`diff --git a/doc b/doc
index 13143e1..cd15fe3 100644
--- a/doc
+++ b/doc
@@ -3,3 +3,4 @@ intro
 context
--- old
+++ new
+  extra${'  '}
 end
@@ -1000 +1001 @@ tail
-old
+new
`)
  assert.equal(diff.added, 3)
  assert.equal(diff.deleted, 2)
  assert.equal(diff.digits, 4)
  assert.deepEqual(diff.metadata, [])
  assert.equal(diff.hunks[1].header, '@@ -1000 +1001 @@ tail')
  assert.deepEqual(diff.hunks.flatMap(h => h.lines), [
    { op: ' ', before: 3, after: 3, text: 'context' },
    { op: '-', before: 4, text: '-- old' },
    { op: '+', after: 4, text: '++ new' },
    { op: '+', after: 5, text: '  extra  ' },
    { op: ' ', before: 5, after: 6, text: 'end' },
    { op: '-', before: 1000, text: 'old' },
    { op: '+', after: 1001, text: 'new' },
  ])
})

test('align uneven edits without borrowing lines across blank context', () => {
  const { hunks } = parsePatch('@@ -6,4 +7,4 @@\r\n-a\r\n-b\r\n+x\r\n\r\n-c\r\n+y\r\n+z\r\n')
  const pairs = alignLines(hunks[0].lines)
  assert.deepEqual(pairs.map(([a, b]) => [a?.before, b?.after, a?.text, b?.text]), [
    [6, 7, 'a', 'x'], [7, undefined, 'b', undefined], [8, 8, '', ''],
    [9, 9, 'c', 'y'], [undefined, 10, undefined, 'z'],
  ])
})

test('missing newline notes stay on the affected side without taking a line number', () => {
  const note = '\\ No newline at end of file'
  const diff = parsePatch(`@@ -1 +1 @@\n-a\n${note}\n+b\n${note}`)
  assert.deepEqual([diff.added, diff.deleted], [1, 1])
  assert.deepEqual(alignLines(diff.hunks[0].lines), [[
    { op: '-', before: 1, text: 'a', note }, { op: '+', after: 1, text: 'b', note },
  ]])
})

test('new and deleted files have a blank opposite side, including empty lines', () => {
  const added = parsePatch('new file mode 100644\n--- /dev/null\n+++ b/f\n@@ -0,0 +1 @@\n+\n')
  assert.deepEqual(added.metadata, ['new file mode 100644'])
  assert.deepEqual(alignLines(added.hunks[0].lines), [[undefined, { op: '+', after: 1, text: '' }]])
  const deleted = parsePatch('@@ -1 +0,0 @@\n-\tlast')
  assert.deepEqual(alignLines(deleted.hunks[0].lines), [[{ op: '-', before: 1, text: '\tlast' }, undefined]])
})

test('a type change can have two file headers but only one deletion and one addition', () => {
  const diff = parsePatch(`diff --git a/f b/f
deleted file mode 100644
--- a/f
+++ /dev/null
@@ -1 +0,0 @@
-old
diff --git a/f b/f
new file mode 120000
--- /dev/null
+++ b/f
@@ -0,0 +1 @@
+target
`)
  assert.deepEqual([diff.deleted, diff.added], [1, 1])
  assert.deepEqual(diff.metadata, ['deleted file mode 100644', 'new file mode 120000'])
  assert.deepEqual(diff.hunks.map(h => h.lines.length), [1, 1])
})

test('mode-only or empty patches do not invent text changes', () => {
  const modes = parsePatch('diff --git a/f b/f\nold mode 100644\nnew mode 100755\n')
  assert.deepEqual(modes.metadata, ['old mode 100644', 'new mode 100755'])
  assert.deepEqual(modes.hunks, [])
  assert.deepEqual(parsePatch('').hunks, [])
})

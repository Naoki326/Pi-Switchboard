import assert from 'node:assert/strict'
import type { RunSummary } from '../src/model.ts'

export function assertDeliveryRef(history: (...args: string[]) => string, run: Pick<RunSummary, 'id' | 'deliveryCommit' | 'revision'>) {
  const ref = 'refs/deliveries/' + run.id
  assert.equal(history('rev-parse', ref), run.deliveryCommit)
  assert.equal(history('rev-parse', ref + '^{tree}'), run.revision)
}

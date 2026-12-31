import type { Requirement, RequirementReceipt } from './requirements.ts'

export function requirementVersions(items: Requirement[]) {
  return items.filter(i => i.text).map(i => `${i.key}@${i.decision}`).sort().join(',')
}

// Only compare the selected attempt's receipts. Task-level evidence may refer
// to a different delivery, even one with identical output and the same tree.
export function requirementChecks(items: Requirement[], receipts: RequirementReceipt[]) {
  const byKey = new Map(receipts.map(r => [r.key, r]))
  return items.filter(i => i.text).map(({ key, decision, text }) => {
    const receipt = byKey.get(key)
    const received = receipt?.decision === decision
    const proof = received ? receipt.proof : undefined
    return { key, decision, text, received, proof, previous: !received ? receipt?.proof : undefined }
  })
}
export type RequirementCheck = ReturnType<typeof requirementChecks>[number]

export function checkStatus({ proof, received }: RequirementCheck) {
  return proof ? '成果已证明' : received ? '执行已获得 · 待核对' : '已记录 · 本次执行未确认获得此版要求 · 待核对'
}

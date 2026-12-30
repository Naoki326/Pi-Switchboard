import type { ChildReview, RequirementVersion } from './model.ts'

export function isAdopted(review: ChildReview) {
  return !review.needsReview && (review.decision === 'full' || review.decision === 'part')
}

export function sameRequirements(items: RequirementVersion[], previous: RequirementVersion[] | undefined) {
  return previous?.length === items.length && items.every((item, i) => item.id === previous[i].id)
}

import { applyRevision } from '../src/produce.js'
import { coverPrompt, figurePrompt, shotPrompt } from '../src/images.js'
import { failure } from './auth.ts'

// Only copy the parts of the plan a creator can edit. Job IDs, original AI text,
// generated files and version history continue to be owned by the team service.
export function reviseVisualPlan(stored: any, input: any) {
  if (!stored?.plan || !stored.jobId) throw failure(400, '请先生成这篇工作稿')
  const production = structuredClone(stored)
  const plan = production.plan
  const editable = { coverText:plan.coverText, cover:{prompt:plan.cover}, images:plan.images, shots:plan.shots }
  const { targets } = applyRevision(editable, {
    coverText:input.coverText, cover:input.cover, images:input.images, shots:input.shots
  }, {canDraw:false})
  plan.coverText = editable.coverText
  plan.cover = editable.cover.prompt
  if (JSON.stringify(plan) === JSON.stringify(stored.plan)) throw failure(400, '未找到要修改的画面，或内容相同')
  const redrawTargets = [...new Set<string>(targets)]
  production.assets ??= []
  for (const target of redrawTargets) {
    const [kind, index] = target.split(':')
    const prompt = kind === 'cover' ? coverPrompt(plan.cover) : kind === 'image'
      ? figurePrompt(plan.images[Number(index)].prompt)
      : shotPrompt(plan.shots[Number(index)].prompt, plan.characters)
    const existing = production.assets.find((asset: any) => asset.target === target)
    if (existing) existing.prompt = prompt
    else production.assets.push({target,prompt,status:'idle'})
  }
  return { production, redrawTargets }
}

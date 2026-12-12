import { limits } from '../src/capability-rules.js'

export function materialRatingSample<T>(total: number, projection: T) {
  return total<limits.sampleMin ? {insufficient:true,total} : projection
}

export function publicRecommendationCandidates(candidates) {
  return candidates.map(({ratingCount,up,share,irrelevant,...row})=>({
    ...row,...materialRatingSample(ratingCount??0,{up,share,irrelevant})
  }))
}

export function canReadMaterialVersion(actor, record, snapshot) {
  return (record.team_id ?? record.teamId) === actor.teamId &&
    (snapshot?.data?.card?.state !== 'draft' || (record.author_id ?? record.authorId) === actor.id)
}

/** Caller-provided aliases are fixed SQL identifiers; actorId is a SQL parameter expression. */
export function visibleMaterialVersionSql(alias: string, recordAlias: string, actorId: string) {
  return "(coalesce(" + alias + ".snapshot#>>'{data,card,state}','published')<>'draft' OR " +
    recordAlias + '.author_id=' + actorId + ')'
}

export function canSeeRestricted(actor, item) {
  if (item.teamId !== actor.teamId) return false
  return !item.restricted || actor.role === 'admin' || item.authorId === actor.id ||
    (item.targetAuthorIds ?? []).includes(actor.id)
}

/** A score may leave the service only as aggregate counts, except in a member's own editable evaluation. */
export function anonymize<T>(rows: T[], score: (row: T) => { rating: string, reasons?: string[] }) {
  const ratings = { up: 0, mid: 0, down: 0 }
  const reasons: Record<string, number> = Object.create(null)
  for (const row of rows) {
    const value = score(row)
    if (Object.hasOwn(ratings, value.rating)) ratings[value.rating] += 1
    for (const reason of new Set(value.reasons ?? [])) reasons[reason] = (reasons[reason] ?? 0) + 1
  }
  return { total: rows.length, ...ratings, reasons }
}

/** Public summaries can discuss aggregate ratings or quote named prose, with separate sentences. */
export function hasNamedScore(text: string,names: Iterable<string>) {
  const known=[...new Set(names)].filter(Boolean)
  return text.split(/[。！？；!?;\n]/u).some(sentence=>
    /👍|😐|👎|[好差中]评|评分|打分|不相关|用不了|质量不够|说明看不懂|过时或有错/u.test(sentence)
      && known.some(name=>sentence.includes(name)))
}

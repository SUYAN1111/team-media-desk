import { defineTask } from './common.js'

export default defineTask({
  "id": "T12",
  "revision": 3,
  "name": "周／月／年复盘",
  "tier": "large",
  "vision": "none",
  "input": "原始统计、下级精华、提案前后指标、非受限观点",
  "instructions": "先写本期小结。周复盘只提榜单、方向、推荐偏好；月复盘检验上期采纳提案并提出任务卡改版或开发建议；年复盘回顾全年方向和已采纳提案。每项写明问题、改动前后、预期效果和下期指标。quotes 只填证据中的观点 ID，程序计算人数和来源次数。只有维持现状可以没有引文。个人方向的资料只用于本人议题。确实发现缺少某类素材时，用 missingPointIds 指向类型为 missing 的公开观点，个人方向不进入需求池。",
  "prohibitions": "不照抄下级统计，不改评分计数，不提本级别不允许的方案，任务卡只改指令和禁止事项。小结和摘要里的数值只可用统计字段引用，例如 {{ratings.total}} 或 {{metrics.adoptedSuggestions}}，由程序填写实际数值。没有依据时不写数值。",
  "output": {
    "main": "{summary,digest,proposals:[{kind,target,problem,quotes:[pointId],beforeAfter,expected,checkMetric}],personalIssues:[{directionId,title}],missingPointIds[]}。summary 不超过 300 字、digest 不超过 150 字，二者不写阿拉伯数字和资料编号，数值写成 {{统计字段路径}}；kind 只用参数 proposalKinds；target 按 kind 写：ranking 为 {materialId,op}，op 取 promote、demote、trial、stale；direction 为 {op,id,label,active}，op 取 add、update、pause；recommend 为 {text}；task-card 为 {cardId,version}，此时 beforeAfter 为 {instructions,prohibitions,before,after}；retain、revert 为 {proposalId}；keep、dev-suggestion 为 {}。其余 beforeAfter 写成 {before,after}；checkMetric 只填 E1 中 metrics 的一个字段名，keep 时填空字符串；quotes 和 missingPointIds 只填 E3 观点的 id。"
  },
  "fallback": "保留确定性统计，可重试文字分析"
})

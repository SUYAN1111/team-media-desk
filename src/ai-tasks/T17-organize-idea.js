import { defineTask } from './common.js'

export default defineTask({
  "id": "T17",
  "revision": 3,
  "name": "灵感自动整理",
  "tier": "small",
  "vision": "none",
  "input": "标题、正文、来源标题、摘要和摘录",
  "instructions": "只依据灵感标题、正文及来源，提炼一句不超过 60 字的摘要、3 至 5 条思路和最多 8 个标签。",
  "prohibitions": "不编造原文没有的信息，不覆盖成员填写或修改的格子。",
  "output": {
    "main": "{summary,outline,tags[]}。summary 不超过 60 字；outline 是一个字符串，每行一条思路；tags 最多 8 个，每个不超过 20 字。"
  },
  "fallback": "保留原灵感",
  validate(_stage, raw) {
    // Models often return the outline as a list of lines and over-long or repeated tags; normalise before checking.
    const value = { ...raw }
    if (Array.isArray(value.outline)) {
      // A line may arrive as an object such as {思路, evidence}; its first non-reference text is the idea.
      const lines = value.outline.map(line => typeof line === 'string' ? line
        : Object.values(line ?? {}).find(text => typeof text === 'string' && !/^E\d+$/.test(text.trim())))
      if (lines.every(line => typeof line === 'string'))
        value.outline = lines.map(line => line.trim()).filter(Boolean).join('\n')
    }
    if (Array.isArray(value.tags))
      value.tags = [...new Set(value.tags.filter(tag => typeof tag === 'string').map(tag => tag.trim())
        .filter(tag => tag && [...tag].length <= 20))].slice(0, 8)
    const ok = typeof value.summary === 'string' && !!value.summary.trim() && [...value.summary].length <= 120 &&
      typeof value.outline === 'string' && !!value.outline.trim() && Array.isArray(value.tags) && value.tags.length <= 8 &&
      value.tags.every(tag => typeof tag === 'string' && !!tag.trim() && [...tag].length <= 20)
    return { ok, value }
  }
})

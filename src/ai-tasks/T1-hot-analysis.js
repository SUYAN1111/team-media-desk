import { defineTask } from './common.js'

const categories = ['工具', 'Skill', '插件', '作品案例', '方法经验', '资讯']
const materialKinds = ['file', 'template', 'prompt', 'skill', 'plugin', 'workflow', 'experience']
const arrayFields = ['howToGet', 'highlights', 'directionFit', 'notFitFor', 'suggestedMaterialKinds']

export default defineTask({
  "id": "T1",
  "revision": 2,
  "name": "热点分析",
  "tier": "medium",
  "vision": "optional",
  "input": "标题、摘要、原文、配图、团队方向、个人方向、同来源素材",
  "instructions": "用一句话说明它是什么、解决什么问题。分类为工具、Skill、插件、作品案例、方法经验、资讯。工具说明获取、条件、开始和输出。案例指出具体做法、位置和可借鉴点。分别分析团队和个人方向的匹配及不适合处。建议整理成哪几类素材。",
  "prohibitions": "不编造安装命令或效果，不声称看过没有提供的页面或图片，不直接生成素材。",
  "output": {
    "main": "{summary:{text,evidence},category,howToGet:[{text,evidence}],highlights:[{text,evidence}],directionFit:[{direction,fit,reason,evidence}],notFitFor:[{text,evidence}],suggestedMaterialKinds:[{kind,evidence}],basis}。category 选工具、Skill、插件、作品案例、方法经验、资讯；kind 使用 file、template、prompt、skill、plugin、workflow、experience。"
  },
  "fallback": "可以直接手写笔记",
  validate(_stage, value, { payload }) {
    const cited = item => item && (
      typeof item.evidence === 'string' && item.evidence.length > 0 ||
      Array.isArray(item.evidence) && item.evidence.length > 0
    )
    // A list entry without evidence (often a 待补 placeholder) is dropped rather than failing the analysis.
    value = { ...value }
    for (const field of arrayFields) if (Array.isArray(value[field])) value[field] = value[field].filter(cited)
    const ok = typeof value.summary?.text === 'string' && !!value.summary.text.trim() && cited(value.summary) &&
      categories.includes(value.category) &&
      arrayFields.every(field => Array.isArray(value[field]) && value[field].length <= 20 && value[field].every(cited)) &&
      value.suggestedMaterialKinds?.every(item => materialKinds.includes(item.kind))
    return { ok, value: { ...value, basis: payload?.basis ?? value.basis } }
  }
})

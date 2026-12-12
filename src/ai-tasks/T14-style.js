import { defineTask } from './common.js'
import { normalizeStyle } from '../style.js'

export default defineTask({
  "id": "T14",
  "revision": 2,
  "name": "风格提炼",
  "tier": "medium",
  "vision": "none",
  "input": "创作者原文和可选风格名称",
  "instructions": "根据创作者原文提炼可照着写的风格。给出短名称、30 字内的一句话概括，说明语气、句式和断句、开头、结构、推理、讲述、衔接。常用词最多 8 个，避免写法最多 5 个，从原文原样摘录 4 至 6 句代表句。",
  "prohibitions": "不编造风格特征，不改写代表句及标点。",
  "output": {
    "main": "{name,summary,tone,sentences,opening,structure,logic,story,flow,words[],avoid[],samples[]}"
  },
  "fallback": "由成员手工整理风格卡",
  validate(_stage, raw, { evidence, payload }) {
    const value = normalizeStyle(raw, payload?.name)
    value.samples = value.samples.filter(quote => evidence.some(source => source.text.includes(quote)))
    return { ok: value.samples.length > 0, value }
  }
})

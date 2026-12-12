import { defineTask } from './common.js'

export default defineTask({
  "id": "T2b-feedback",
  "name": "心得整理成试法",
  "tier": "small",
  "vision": "none",
  "input": "素材与可见心得",
  "instructions": "从可见的署名心得整理成可操作的试法，写清适用条件、动作和检查方法。",
  "prohibitions": "不添加心得里没有的结论或信息。",
  "output": {
    "main": "{trial:\"可以按步骤实际尝试的方法\"}"
  },
  "fallback": "保留原心得"
})

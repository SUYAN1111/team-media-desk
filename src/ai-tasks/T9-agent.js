import { defineTask } from './common.js'

export default defineTask({
  "id": "T9",
  "revision": 2,
  "name": "Agent 方案",
  "tier": "large",
  "vision": "none",
  "input": "需求、可使用工具、Skill 和样例",
  "instructions": "说明目标、每一步的动作与工具、输入输出、人工决定点和验收。至少两组输入输出样例，附 SKILL.md 草稿。插件一律标外部使用，Skill 按素材卡标注。",
  "prohibitions": "不引用素材库中不存在的工具，不写密钥。",
  "output": {
    "main": "{goal,examples[],steps:[{action,tool,input,output,human}],acceptance[],skillDraft}。examples 至少两组 {input,output}；tool 只填用料表中素材的 id，没有合适的就省略 tool 并在 human 中说明。"
  },
  "fallback": "保留已有步骤并提示成员补全"
})

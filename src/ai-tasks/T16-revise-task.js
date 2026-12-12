import { defineTask } from './common.js'

export default defineTask({
  "id": "T16",
  "name": "任务卡改版起草",
  "tier": "medium",
  "vision": "none",
  "input": "当前指令、禁止事项、提案和相关原话",
  "instructions": "只修改 AI 指令和禁止事项。给出逐项改动前后对照并说明对应的问题。",
  "prohibitions": "不修改输入、档位、格式、代码和校验规则。",
  "output": {
    "main": "{instructions,prohibitions,changes:[{before,after,reason}]}"
  },
  "fallback": "保留当前生效版本，管理员可重新起草"
})

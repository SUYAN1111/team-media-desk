import { defineTask } from './common.js'

export default defineTask({
  "id": "T4",
  "revision": 3,
  "name": "素材推荐",
  "tier": "medium",
  "vision": "none",
  "input": "需求卡、候选素材、团队推荐偏好",
  "instructions": "在候选中最多选 8 条。说明在本次任务的作用、允许的用法和推荐理由。按素材的不适用情况排除候选，没有合适的返回空列表。",
  "prohibitions": "不推荐候选以外的素材，不选择素材类型未允许的用法。",
  "output": {
    "main": "{items:[{id,role,reason}]}。id 只用 E2 候选素材的 id；role 只能原样填该候选 usages 中的一个值；reason 不超过 300 字。"
  },
  "fallback": "显示程序筛选列表，由成员选择"
})

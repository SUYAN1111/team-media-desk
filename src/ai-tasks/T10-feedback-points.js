import { defineTask } from './common.js'

export default defineTask({
  "id": "T10",
  "revision": 2,
  "name": "评价文字拆解",
  "tier": "medium",
  "vision": "none",
  "input": "可见文字、素材清单和汇总评分",
  "instructions": "每次最多拆解 10 条文字。逐条标明原文字编号、对象、性质、原话、是否具体可操作。对象可为素材、推荐、方向、榜单、制作流程。性质是优点、问题、建议或缺失需求。原话原样摘录。",
  "prohibitions": "不得把逐条评分、表情或原因标签与人名对应，不改写引文。",
  "output": {
    "main": "{points:[{textId,target,type,quote,specific}]}。textId 填评价文字编号；target 写成 {kind,id}，kind 取参数 targets 之一，素材用其 id；type 取参数 pointTypes 之一；quote 从原文逐字摘录；specific 是 true 或 false。"
  },
  "fallback": "保留未处理文字，供后续有权限的复盘重试"
})

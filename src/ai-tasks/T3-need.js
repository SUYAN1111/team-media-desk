import { defineTask } from './common.js'

export default defineTask({
  "id": "T3",
  "revision": 3,
  "name": "需求理解",
  "tier": "medium",
  "vision": "none",
  "input": "需求、附件正文、六类成品的必需信息",
  "instructions": "判断六类成品之一，判断不了时令 format 为空并给两个不同的可能供成员选。用必需信息清单的字段键标明已知和缺失项。known 的 value 引用资料原文并注明依据。只问会改变结果的问题，最多 3 项。",
  "prohibitions": "不补写用户没提供的要求。",
  "output": {
    "main": "{format,alternatives[],known:{项:{value,evidence}},missing:[{item,question}]}。format 和 alternatives 只用 E3 中的成品键；known 与 missing 的项只用该成品的字段键；known 的 value 逐字摘自 E1 或 E2，evidence 填对应编号；missing 最多 3 项。"
  },
  "fallback": "显示必需信息表单，由成员手填"
})

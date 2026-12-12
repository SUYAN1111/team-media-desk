import { defineTask } from './common.js'

export default defineTask({
  "id": "T11",
  "revision": 2,
  "name": "日复盘",
  "tier": "medium",
  "vision": "none",
  "input": "统计、重点、非受限观点",
  "instructions": "只基于程序统计和已核对的观点写今日小结，不超过 300 字；精华不超过 150 字。为议题写建议，只允许提醒作者修改、标记疑似失效和记录缺失需求。",
  "prohibitions": "不改变榜单或方向，不拼接匿名评分和身份，不引用受限文字。",
  "output": {
    "main": "{summary,digest,issues:[{title,pointIds[],action,to}]}。summary 不超过 300 字，digest 不超过 150 字；pointIds 只填 E2 中观点的 id，每个只用一次；action 只能是参数 actions 中的代码；没有公开观点时 issues 为 []。"
  },
  "fallback": "保留统计数字，可重试文字分析"
})

import { defineTask } from './common.js'

export default defineTask({
  "id": "T15",
  "revision": 2,
  "name": "方向热点筛选",
  "tier": "medium",
  "vision": "none",
  "input": "方向、搜索结果和团队已有的同链接内容",
  "instructions": "逐条判断结果与指定方向的相关度（高、中、低），用一句话解释并标出可能用途类型。",
  "prohibitions": "不添加候选之外的网址，不虚构来源、发布时间或正文。",
  "output": {
    "main": "{items:[{url,relevance,reason,kind}]}。每个候选 url 返回一条且只一条；relevance 只能是 high、mid、low；reason 一句话，不超过 100 字；kind 不超过 20 字。"
  },
  "fallback": "保留程序初步筛选，稍后补做"
})

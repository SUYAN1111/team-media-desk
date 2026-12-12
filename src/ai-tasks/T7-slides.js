import { defineTask } from './common.js'

export default defineTask({
  "id": "T7",
  "revision": 2,
  "name": "PPT 大纲",
  "tier": "large",
  "vision": "none",
  "input": "需求、资料和模板版式",
  "instructions": "逐页写标题、要点、版式建议、资料、图表和配图。每页不超过 5 条，每条不超过 30 字。使用模板版式名，说明必须替换的位置。分段时只写指定页码。",
  "prohibitions": "不虚构引用、模板版式和资料数据。",
  "output": {
    "main": "{slides:[{title,bullets[],layout,assets[],notes}]}。每页 bullets 最多 5 条、每条不超过 30 字；layout 只填用料表 layouts 中的名称，没有 layouts 时填空字符串；assets 只填用料表 files 中的文件 id，没有就填 []。"
  },
  "fallback": "保留已生成的大纲，由成员继续填写",
  "split": {
    "stage": "main",
    "threshold": 15,
    "unit": "pages",
    "batch": 10
  }
})

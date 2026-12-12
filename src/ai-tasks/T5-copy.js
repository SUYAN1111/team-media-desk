import { defineTask } from './common.js'

export default defineTask({
  "id": "T5",
  "revision": 2,
  "name": "文案生成",
  "tier": "large",
  "vision": "none",
  "input": "需求卡、确认方案、事实资料、写作要求、经验、风格卡",
  "instructions": "策划按平台、受众、字数和目的定标题、小标题和要用的事实。产品事实只来自事实资料并注明出处。逐条写出经验规则和风格卡怎样落实，图文帖子注明配图放在哪一段。正文按已确认的策划写纯文本，接续生成时只完成指定小标题。",
  "prohibitions": "不引入无来源的产品事实、禁用词、结构化标注或无关的视频分镜与角色。",
  "output": {
    "plan": "{title,coverText,outline[],facts:[{text,evidence}],rulesApplied:[{rule,how}],images:[{anchor,caption}],promptVariables:{},length}。outline 是字符串数组，每条不超过 500 字；coverText 不超过 300 字；facts 的 evidence 只填用料中的事实资料编号；参数 experience 中的每条规则都要在 rulesApplied 中出现一次，rule 填其 id 或 title；length 必须是整数字数，资料没给字数时按平台和成品类型估一个整数；图文帖子 images 至少一条；promptVariables 的值都是字符串。",
    "body": "{text:\"纯文本正文\"}"
  },
  "fallback": "保留已生成部分，允许续写或手工完成",
  "split": {
    "stage": "body",
    "threshold": 2500,
    "unit": "outline"
  }
})

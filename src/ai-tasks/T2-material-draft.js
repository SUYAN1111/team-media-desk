import { defineTask } from './common.js'

export default defineTask({
  "id": "T2",
  "revision": 4,
  "fieldEvidence": ["fields"],
  "name": "灵感→素材草拟",
  "tier": "large",
  "vision": "optional",
  "input": "灵感、笔记、已保存的分析、原文、图片、附件、字段定义、标签",
  "instructions": "kinds 阶段判断能拆出哪几类素材，最多 6 条，逐条说明依据。fields 阶段只提议其必填项有资料支持的类型。逐格填写并注明证据，无资料写「待补」。获取链接和许可照抄原文；场景、成品类型和默认用法按清单选择。SKILL.md 全文原样写入。",
  "prohibitions": "不写亲测状态。插件／工具没有「能否直接调用」字段，不改写 SKILL.md。",
  "output": {
    "kinds": "{candidates:[{kind,evidence}]}。kind 只能是 file、template、prompt、skill、plugin、workflow、experience 之一。",
    "fields": "{candidates:[{kind,fields:{字段名:{value,evidence}}}]}。以下规则优先于上面的说明：kind 只用参数 kinds 中的代码，每种最多一条；字段名用 E7 中该类型的键，如 title、summary、fields.step；只写有资料支持的格子，没有资料的格子整格省略，不写「待补」；evidence 只写资料编号数组，如 [\"E1\"]；有 options 的字段写选项代码，如 cited、unknown；formats 写数组，只从参数 formats 的代码中选；scenes、channels 写数组，只从 E8 的取值中选；defaultUsage 只从参数 allowedUsages 中该类型的取值选；materialUrl、source.url、source.license 逐字照抄资料原文；fields.steps 写 [{action,uses,by,output}]；不写 fields.callable 和 fields.skillBody，由程序填写；body 不超过 600 字，其他格子简短。"
  },
  "fallback": "打开空白素材卡，由成员手工填写",
  "stageTier": {
    "kinds": "medium",
    "fields": "large"
  }
})

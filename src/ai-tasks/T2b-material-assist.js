import { defineTask } from './common.js'

export default defineTask({
  "id": "T2b",
  "revision": 3,
  "fieldEvidence": ["main"],
  "name": "素材卡辅助填写",
  "tier": "medium",
  "vision": "optional",
  "input": "已填内容、上传文件、来源页面、SKILL.md、素材字段和场景标签",
  "instructions": "只填空着的格子。逐格写证据，无资料写「待补」。链接、许可和 SKILL.md 全文照抄原文，默认用法在允许范围内选择。",
  "prohibitions": "不覆盖成员已填内容，不填写亲测状态，不判断能否直接调用。",
  "output": {
    "main": "{fields:{字段名:{value,evidence}}}。以下规则优先于上面的说明：字段名用 E5 中的键，如 summary、fields.runtime；参数 field 不为空时只写这一格；只写有资料支持的空格子，没有资料的格子整格省略，不写「待补」；evidence 只写资料编号数组，如 [\"E3\"]；有 options 的字段写选项代码；formats 写数组，只从参数 formats 的代码中选；scenes、channels 写数组，只从 E6 的取值中选；defaultUsage 只从参数 allowedUsages 中选；materialUrl、source.url、source.license 逐字照抄资料原文；fields.steps 写 [{action,uses,by,output}]；不写 fields.callable 和 fields.skillBody，由程序填写；body 不超过 600 字。"
  },
  "fallback": "由成员手工填写"
})

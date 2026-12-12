import { defineTask } from './common.js'

export default defineTask({
  "id": "T6",
  "revision": 3,
  "name": "图片方案",
  "tier": "medium",
  "vision": "optional",
  "input": "需求、模板、用料表、参考图片与配图位置",
  "instructions": "逐张输出画面描述、中文和英文生图提示词，交代画面构图、光线、配色与尺寸。上图文字与禁止元素单独列出。区分必须出现的原图和仅作外观参考的图片。有视觉输入时把参考图的风格写成文字，无法读图时注明。",
  "prohibitions": "不把上图文字写进生图提示词，不重新生成必须原样使用的图片。",
  "output": {
    "main": "{images:[{scene,prompt,promptEn,negative,overlayText[],size,references:[{fileId,role}]}]}。图文帖子按参数 copy.images 逐条出图，数量相同、顺序一致；size 写成 1080x1350 这样的宽x高；overlayText 每行不超过 20 字，且不写进 prompt；references 只引用用料表中角色为 required-image 或 image-reference 的文件 id，role 填该角色，没有就填 []。",
    "image": "图片文件"
  },
  "fallback": "保留已写文案，按成品类型准备图片接管包"
})

import { productFormats, usageLabels } from './capability-rules.js'

export const makingFormats = {
  copy: { label: productFormats.copy.label, main: '完整文稿', extra: '配图位置和说明' },
  post: { label: productFormats.post.label, main: '完整文稿', extra: '配图位置和说明' },
  image: { label: productFormats.image.label, main: '用途、尺寸、构图和上图文字', extra: '参考方式与外部制作要求', file: '01-画面要求.md' },
  slides: { label: productFormats.slides.label, main: '叙事目标、受众和模板要求', extra: '版式与配图原则', entries: '逐页大纲', unit: '页', file: '01-逐页大纲.md' },
  video: { label: productFormats.video.label, main: '完整脚本、受众和总时长', extra: '实拍、生成与剪辑要求', entries: '分镜', unit: '镜', file: '01-脚本与分镜.md' },
  agent: { label: productFormats.agent.label, main: '任务目标、输入样例和预期输出', extra: '技能入口、使用条件和验收方法',
    entries: '一次真实使用流程', unit: '步', file: '01-目标与流程.md' }
}

export const materialRoles = ['reference', 'instruction', 'attachment', 'template', 'required-image', 'image-reference']
  .map(role => [role, usageLabels[role]])

export const makingInputGroups = {
  required:'必须原样使用', appearance:'只作外观参考', delivery:'交付附件',
  facts:'事实资料', templates:'模板', rules:'写作要求', task:'任务附件'
}

const writingNeed = { audience:'受众', purpose:'目的', platform:'平台', length:'字数', facts:'事实资料' }
export const makingNeedFields = {
  copy: writingNeed,
  post: { ...writingNeed, imagePurpose:'配图用途', imageSize:'配图尺寸' },
  image: { purpose:'用途', size:'尺寸', required:'必须出现的元素', overlayText:'上图文字' },
  slides: { audience:'受众', purpose:'目的', pages:'页数', template:'模板', sources:'资料' },
  video: { duration:'时长', audience:'受众', ratio:'画面比例', sources:'已有素材' },
  agent: { goal:'任务', examples:'输入输出样例', decisions:'人工决定点' }
}

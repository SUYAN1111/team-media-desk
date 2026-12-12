import { defaultSceneTags } from '../src/capability-rules.js'

const examples = {
  file: { usage: 'reference', url: 'https://example.org/design-guide.pdf',
    fields: { description: '可引用的团队排版规范。', placement: 'reference' } },
  template: { usage: 'template', url: 'https://example.org/presentation.pptx',
    fields: { structure: '封面、目录、案例三页。', replaceSlots: '替换品牌名称和示例。' } },
  prompt: { usage: 'instruction', body: '先写结论。\n\n使用 {{主题}}。',
    fields: { variables: '主题为这次汇报的内容。', sampleOutput: '一句结论及两条证据。' } },
  skill: { usage: 'instruction', url: 'https://github.com/example/layout-skill',
    fields: { runtime: '需要桌面编辑器。', io: '输入草稿，输出可编辑演示文稿。',
      steps: '打开草稿并运行布局检查。', callable: 'external' } },
  plugin: { usage: 'instruction', url: 'https://example.org/layout-plugin',
    fields: { step: '先检查封面标题。', start: '打开工具，导入演示文稿。' } },
  workflow: { usage: 'instruction',
    fields: { inputs: '草稿和两张参考图。', steps: [{ action: '核对标题', uses: '排版规范', by: '作者', output: '标题草案' }],
      decisions: '确认是否需要替换示例。', delivery: '可编辑演示文稿。' } },
  experience: { usage: 'instruction', body: '把每页标题改为一个结论。',
    fields: { why: '读者能在浏览目录时先看清每页结论。' } }
}

export function fullCard(kind, overrides = {}) {
  const example = examples[kind]
  const { data: supplied = {}, ...input } = overrides
  const { card: changed = {}, ...data } = supplied
  return {
    kind, title: '素材样例 · ' + kind, body: example.body ?? '', ...input,
    data: {
      summary: '辅助团队完成创作与版式检查。', untested: true,
      ...(example.url && { materialUrl: example.url }), ...data,
      card: {
        formats: ['slides'], scenes: [defaultSceneTags.scenes[1]], channels: [],
        defaultUsage: example.usage, source: { origin: 'original' }, pending: [], ...changed,
        fields: { ...structuredClone(example.fields), ...changed.fields }
      }
    }
  }
}

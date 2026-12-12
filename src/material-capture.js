export const materialKinds = [
  ['prompt', '提示词'], ['skill', 'Skill'], ['image', '图片'], ['plugin', '插件'], ['reference', '参考资料']
]

// Only the public source text participates in extraction and its cache key.
export function materialSourceText(item) {
  return {
    title: item.originalTitle || item.title || '',
    description: item.description || item.originalSummary || item.summary || '',
    excerpt: item.excerpt || '',
    url: item.url || '',
    publishedAt: item.publishedAt || '',
    releaseVersion: item.releaseVersion || ''
  }
}

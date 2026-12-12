import { tr } from './teamLocale.js'
import React from 'react'
import { enc, request, safeUrl, useLongOperation, useResource, useOperation, write } from './teamApi.js'
import { StylePreview } from './teamPublishedStyle.jsx'

function WritingRule({ rule, busy, toggle }) {
  return <article>
    <strong>{rule.name}</strong>
    <p>{rule.rule}</p>
    {rule.evidence && <small>{rule.evidence}</small>}
    <button type="button" className="md-btn" disabled={busy} onClick={() => toggle(rule)}>
      {tr(rule.status === 'active' ? '停用规则' : rule.status === 'disabled' ? '重新启用' : '加入我的写作规则')}
    </button>
  </article>
}

export function StyleTools({ base, revision, refresh, open }) {
  const [name, setName] = React.useState(''),
    [text, setText] = React.useState(''),
    [urls, setUrls] = React.useState(''),
    [posts, choose] = React.useState([]),
    [preview, setPreview] = React.useState(null)
  const records = useResource(base + '/imports/posts', revision)
  const rules = useResource(base + '/writing/rules', revision)
  const op = useOperation()
  const extraction = useOperation()
  const longExtraction = useLongOperation(base + '/styles/previews')
  async function extract() {
    const sources = urls.trim() ? urls.trim().split(/\s+/) : []
    if (sources.some((v) => !safeUrl(v))) throw Error(tr('请使用有效的网页链接'))
    setPreview(await longExtraction.run(undefined, {
      name,
      text,
      urls: sources,
      postIds: posts
    }))
  }
  function toggle(rule) {
    op.run(async () => {
      await write(base + '/writing/rules', 'PUT', {
        name: rule.name, status: rule.status === 'active' ? 'disabled' : 'active'
      })
      refresh()
    })
  }
  async function downloadSkill() {
    const info = await request(base + '/writing/skill')
    const url = URL.createObjectURL(new Blob([info.text], { type: 'text/markdown;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url
    a.download = 'SKILL.md'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 800)
  }
  return (
    <>
      <details>
        <summary>{tr('从作品提炼风格')}</summary>
        {preview ? <StylePreview base={base} preview={preview} onCancel={() => setPreview(null)} onSaved={row => {
          setPreview(null)
          refresh()
          open({ type: 'styles', row })
        }} /> : <form
          className="tm-fields"
          onSubmit={(e) => {
            e.preventDefault()
            extraction.run(extract)
          }}
        >
          <p>{tr('选一篇你想借鉴的作品。你的 AI 会总结它的写法，你可以先看结果，再决定是否存入团队风格库。')}</p>
          <small>{tr('提炼会使用你的模型额度。预览和保存已有结果无需再次调用 AI。')}</small>
          <label>
            {tr('风格名称（选填）')}
            <input value={name} maxLength={20} disabled={extraction.busy} onChange={(e) => setName(e.target.value)} placeholder={tr('例如：我的实测教程')} />
          </label>
          <label>
            {tr('粘贴作品正文')}
            <textarea value={text} disabled={extraction.busy} onChange={(e) => setText(e.target.value)} />
          </label>
          <label>
            {tr('或填公开文章链接（每行一个）')}
            <textarea value={urls} disabled={extraction.busy} onChange={(e) => setUrls(e.target.value)} />
          </label>
          {records.error && <p role="alert">{records.error}</p>}
          {records.value?.items.length > 0 && (
            <label>
              {tr('已导入的本人作品')}
              <select
                multiple
                disabled={extraction.busy}
                value={posts}
                onChange={(e) => choose([...e.target.selectedOptions].map((el) => el.value))}
              >
                {records.value.items.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          <button className="md-btn" disabled={extraction.busy || (!text.trim() && !urls.trim() && !posts.length)}>
            {tr(extraction.busy ? 'AI 正在提炼…' : '用我的 AI 提炼')}
          </button>
          {extraction.error && <p role="alert">{extraction.error}</p>}
        </form>}
      </details>
      <details>
        <summary>{tr('我的写作建议与已启用规则')}</summary>
        {rules.error ? <p role="alert">{rules.error}</p> : !rules.value ? <p role="status">{tr('正在读取写作规则…')}</p> : <>
          <h3>{tr('待采纳的改稿建议')}</h3>
          {rules.value.items.some(r => r.status === 'suggested')
            ? <div className="tm-list">{rules.value.items.filter(r => r.status === 'suggested').map(rule =>
                <WritingRule key={rule.name} rule={rule} busy={op.busy} toggle={toggle} />
              )}</div>
            : <p>{tr('暂无新的改稿建议。修改并保存至少两篇不同的 AI 初稿后，如果平均篇幅缩短或增加超过 15%，这里会建议调整初稿长短。')}</p>}
          <h3>{tr('已启用的个人规则')}</h3>
          <p>{tr('你采纳的建议和从复盘存下的规则，会交给 AI 在你下次写稿时参考。')}</p>
          {rules.value.items.some(r => r.status === 'active')
            ? <div className="tm-list">{rules.value.items.filter(r => r.status === 'active').map(rule =>
                <WritingRule key={rule.name} rule={rule} busy={op.busy} toggle={toggle} />
              )}</div>
            : <p>{tr('你还没有启用个人规则。')}</p>}
          {rules.value.items.some(r => r.status === 'disabled') && <details>
            <summary>{tr('已停用的规则')}</summary>
            <div className="tm-list">{rules.value.items.filter(r => r.status === 'disabled').map(rule =>
              <WritingRule key={rule.name} rule={rule} busy={op.busy} toggle={toggle} />
            )}</div>
          </details>}
          <details>
            <summary>{tr('更多')}</summary>
            <p>{tr('需要在别的写作工具用同一套写法时，可以下载 SKILL.md。文件包含导出时的默认风格和已启用规则。以后调整了写法，可以重新下载。')}</p>
            {!rules.value.canExport && <p>{tr('先在风格卡点「用这个写」，或启用一条个人规则，即可导出。')}</p>}
            <button className="md-btn" disabled={op.busy || !rules.value.canExport} onClick={() => op.run(downloadSkill)}>
              {tr('下载我的写作说明（SKILL.md）')}
            </button>
          </details>
        </>}
        {op.error && <p role="alert">{op.error}</p>}
      </details>
    </>
  )
}
export function AccountTools({ base, revision, refresh }) {
  const [url, setUrl] = React.useState(''),
    [message, notify] = React.useState('')
  const imported = useResource(base + '/imports/posts', revision)
  const op = useOperation()
  async function submit() {
    const res = await write(base + '/imports/accounts', 'POST', { url: url.trim() })
    notify('读到 ' + res.count + ' 条，新增 ' + res.added + ' 条')
    refresh()
  }
  return (
    <>
      <details>
        <summary>{tr('导入或刷新本人公开账号')}</summary>
        <form
          className="tm-tools"
          onSubmit={(e) => {
            e.preventDefault()
            op.run(submit)
          }}
        >
          <label>
            {tr('公开账号网址')}
            <input type="url" required value={url} onChange={(e) => setUrl(e.target.value)} />
          </label>
          <button className="md-btn" disabled={op.busy}>{tr('导入或刷新')}</button>
        </form>
        <p role="status">{message}</p>
        <div className="tm-list">
          {imported.value?.items.map((r) => (
            <article key={r.id}>
              <strong>{r.title}</strong>
              {safeUrl(r.url) && (
                <a href={r.url} target="_blank" rel="noopener noreferrer">
                  {tr('查看原帖')}
                </a>
              )}
            </article>
          ))}
        </div>
      </details>
      {op.error && <p role="alert">{op.error}</p>}
    </>
  )
}

export function ImageDiagnostic({base}) {
  const [image,setImage]=React.useState(null)
  const op=useOperation()
  return <details>
    <summary>{tr('生图测试')}</summary>
    <button className="md-btn" disabled={op.busy}
      onClick={()=>op.run(async()=>setImage(await write(base+'/images/test','POST',{})))}>
      {tr('试画一张')}
    </button>
    {image && <img alt={tr('生图测试结果')} style={{maxWidth:240}} src={base+'/files/'+enc(image.id)} />}
    {op.error && <p role="alert">{op.error}</p>}
  </details>
}

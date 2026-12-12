import { zipDirectory } from './teamZipDirectory.js'
import React from 'react'
import { enc, safeUrl, uploadFile, useOperation, useResource, write } from './teamApi.js'
import { Dialog } from './ui.jsx'
import { ArtifactPosts, PostLinkDialog } from './teamPosts.jsx'
import { EvaluationControl } from './teamEvaluation.jsx'
import { tr } from './teamLocale.js'

const destinations = [
  { name: 'X', url: 'https://x.com/compose/post', instruction: '登录后在发布编辑器中自行填写并发布。' },
  { name: 'Telegram', url: 'https://web.telegram.org/', instruction: '登录网页版后自行打开目标频道，再撰写和发布。' }
]

function FileQueue({ base, files, setFiles, multiple, label, op, accept, inspect }) {
  return <fieldset>
    <legend>{tr(label)}</legend>
    <label>{tr('选择文件')}<input type="file" accept={accept} multiple={multiple} disabled={op.busy}
      onChange={event => {
        const selected = [...event.target.files]
        event.target.value = ''
        op.run(async () => {
          for (const file of selected) {
            try {
              const contents = inspect ? await inspect(file) : undefined
              const descriptor = await uploadFile(base, file)
              if (contents) descriptor.contents = contents
              setFiles(previous => multiple ? [...previous, descriptor] : [descriptor])
            } catch (error) { throw Error(file.name + '：' + error.message) }
          }
        })
      }} /></label>
    {files.map(file => <div key={file.id} className="tm-tools">
      <span>{file.name}</span>
      {file.contents && <details><summary>{tr('将随制作包公开的文件')} · {file.contents.length}</summary>
        <ul>{file.contents.map((name,index) => <li key={index}>{name}</li>)}</ul>
      </details>}
      <button type="button" className="md-btn is-small" disabled={op.busy}
        onClick={() => setFiles(previous => previous.filter(item => item.id !== file.id))}>{tr('移除')}</button>
    </div>)}
  </fieldset>
}

export function ExternalArtifactStudio({ base, close, refresh, open }) {
  const [title, setTitle] = React.useState('')
  const [body, setBody] = React.useState('')
  const [workUrl, setUrl] = React.useState('')
  const [files, setFiles] = React.useState([])
  const attempt = React.useRef(null)
  const op = useOperation()
  async function save() {
    attempt.current ??= { key: crypto.randomUUID(), payload: { title, body, workUrl, files: files.map(file => file.id) } }
    const { payload, key } = attempt.current
    let row
    try { row = await write(base + '/artifacts/external', 'POST', payload, key) }
    catch (error) { if (error.status >= 400 && error.status < 500) attempt.current = null; throw error }
    refresh()
    open({ type: 'artifacts', row })
  }
  return <Dialog title={tr('添加外部作品')} className="tm-sheet" onClose={() => { if (!op.busy) close() }}>
    <div className="tm-fields">
      <label>{tr('作品名称')}<input value={title} maxLength={1500} disabled={op.busy || !!attempt.current}
        onChange={event => setTitle(event.target.value)} /></label>
      <label>{tr('作品正文')}<textarea rows={5} maxLength={60000} value={body} disabled={op.busy || !!attempt.current}
        onChange={event => setBody(event.target.value)} /></label>
      <label>{tr('作品在线链接')}<input type="url" value={workUrl} disabled={op.busy || !!attempt.current}
        onChange={event => setUrl(event.target.value)} /></label>
      {!attempt.current && <FileQueue base={base} files={files} setFiles={setFiles} op={op} multiple label="最终作品文件" />}
      {op.error && <p role="alert">{op.error}</p>}
      <button type="button" className="md-btn is-primary" disabled={op.busy || !title.trim()}
        onClick={() => op.run(save)}>{tr(attempt.current ? '重试保存' : '保存外部作品')}</button>
    </div>
  </Dialog>
}

export function ArtifactDelivery({ base, row, me, people, team, revision, refresh, open, initialReturn, evaluationDue }) {
  const endpoint = base + '/artifacts/' + enc(row.id)
  const own = row.authorId === me.id
  const handoff = row.data?.handoff || {}
  const making = row.data?.making
  const [mode, setMode] = React.useState(initialReturn?'return':'')
  const [registering, setRegistering] = React.useState(false)
  const [title, setTitle] = React.useState(row.title)
  const [body, setBody] = React.useState(row.body)
  const [workUrl, setUrl] = React.useState(handoff.workUrl || '')
  const [files, setFiles] = React.useState([])
  const [packageFiles, setPackage] = React.useState([])
  const [destination, setDestination] = React.useState(destinations[0].name)
  const [comment, setComment] = React.useState('')
  const [restricted, setRestricted] = React.useState(false)
  const [commentsRevision, reload] = React.useReducer(n => n + 1, 0)
  const comments = useResource(endpoint + '/comments', revision + '/' + commentsRevision, 12000)
  const op = useOperation()
  const attempt = React.useRef(null)
  const target = destinations.find(entry => entry.name === destination)
  const fileUrl = file => base + '/files/' + enc(file.id)
  function begin(next) {
    setMode(next)
    op.clear()
    attempt.current = null
    if (next === 'return') {
      setTitle(row.title)
      setBody(row.body)
      setUrl(handoff.workUrl || '')
      setFiles([])
      setPackage([])
    }
  }
  async function versioned(path, method, payload) {
    attempt.current ??= { path, method, payload, key: crypto.randomUUID() }
    const retry = attempt.current
    try {
      const next = await write(retry.path, retry.method, retry.payload, retry.key)
      attempt.current = null
      refresh()
      open({ type: 'artifacts', row: next, evaluationDue: next.evaluationDue })
    } catch (error) {
      if (error.status >= 400 && error.status < 500) attempt.current = null
      throw error
    }
  }
  async function sendComment() {
    attempt.current ??= { payload: { body: comment, restricted }, key: crypto.randomUUID() }
    try {
      await write(endpoint + '/comments', 'POST', attempt.current.payload, attempt.current.key)
    } catch (error) {
      if (error.status >= 400 && error.status < 500) attempt.current = null
      throw error
    }
    attempt.current = null
    setComment('')
    setRestricted(false)
    reload()
  }
  return <section className="tm-artifact-handoff">
    <h3>{tr('作品回传和发布登记')}</h3>
    {making && <p role="status">{tr(making.returned ? '已有最终作品' : '尚未回传')}</p>}
    {handoff.placement && <div><h4>{tr('配图位置和说明')}</h4><p className="tm-prewrap">{handoff.placement}</p></div>}
    <div className="tm-tools">
      {safeUrl(handoff.workUrl) && <a href={safeUrl(handoff.workUrl)} target="_blank" rel="noreferrer">{tr('打开作品在线链接')}</a>}
      {(row.data?.attachments || []).filter(file => typeof file === 'object' && file.id).map(file =>
        <a key={file.id} href={fileUrl(file)} download>{tr('下载最终文件')} · {file.name}</a>)}
      {handoff.package && <a href={fileUrl(handoff.package)} download>{tr('下载成员上传的制作包')} · {handoff.package.name}</a>}
    </div>
    {own && <div className="tm-tools">
      {making && <button type="button" className="md-btn" disabled={op.busy}
        onClick={() => open({ type: 'makings', row })}>{tr('继续本次制作')}</button>}
      <button type="button" className="md-btn" disabled={op.busy} onClick={() => begin('return')}>{tr('回传成品')}</button>
      <button type="button" className="md-btn" disabled={op.busy} onClick={() => begin('publish')}>{tr('去平台发布')}</button>
      <button type="button" className="md-btn" disabled={op.busy} onClick={() => {
        begin('')
        setRegistering(true)
      }}>{tr('已发布')}</button>
      <EvaluationControl base={base} row={row} revision={revision} due={evaluationDue} refresh={refresh} />
    </div>}
    <ArtifactPosts base={base} row={row} own={own} team={team} revision={revision} refresh={refresh} />
    {registering && <PostLinkDialog base={base} artifactId={row.id} revision={revision}
      finish={() => setRegistering(false)} refresh={refresh} />}

    {mode === 'return' && <fieldset className="tm-fields">
      <legend>{tr('回传成品')}</legend>
      <label>{tr('作品名称')}<input value={title} maxLength={1500} disabled={op.busy || !!attempt.current}
        onChange={event => setTitle(event.target.value)} /></label>
      <label>{tr('作品正文或说明')}<textarea rows={3} value={body} maxLength={60000} disabled={op.busy || !!attempt.current}
        onChange={event => setBody(event.target.value)} /></label>
      <label>{tr('作品在线链接')}<input type="url" value={workUrl} disabled={op.busy || !!attempt.current}
        onChange={event => setUrl(event.target.value)} /></label>
      {!attempt.current && <>
        <FileQueue base={base} files={files} setFiles={setFiles} op={op} multiple label="最终作品文件" />
        <FileQueue base={base} files={packageFiles} setFiles={setPackage} op={op} accept=".zip" inspect={zipDirectory} label="制作包（可选）" />
      </>}
      <small>{tr('新文件保存后替换当前附件。保留已有附件时无需重新选择。')}</small>
      <div className="tm-tools">
        <button type="button" className="md-btn" disabled={op.busy} onClick={() => begin('')}>{tr('取消')}</button>
        <button type="button" className="md-btn is-primary" disabled={op.busy || !title.trim()} onClick={() => op.run(() =>
          versioned(endpoint + '/handoff', 'PATCH', { version: row.version, title, body, workUrl,
            ...(files.length && { files: files.map(file => file.id) }),
            ...(packageFiles.length && { packageId: packageFiles[0].id }) }))}>{tr('保存回传')}</button>
      </div>
    </fieldset>}
    {mode === 'publish' && <fieldset>
      <legend>{tr('去平台发布')}</legend>
      <label>{tr('选择平台')}<select value={destination} onChange={event => setDestination(event.target.value)}>
        {destinations.map(entry => <option key={entry.name}>{entry.name}</option>)}
      </select></label>
      <p>{tr(target.instruction)}</p>
      <a className="md-btn" href={target.url} target="_blank" rel="noopener noreferrer">{tr('在浏览器打开平台')}</a>
      <button type="button" className="md-btn" onClick={() => begin('')}>{tr('关闭')}</button>
    </fieldset>}
    <fieldset>
      <legend>{tr('署名评论')}</legend>
      {comments.value?.items.map(entry => <article key={entry.id}>
        <small>{people.find(person => person.id === entry.authorId)?.name || entry.authorId} · v{entry.version}
          {entry.restricted && ' · 受限文字'}</small>
        <p className="tm-prewrap">{entry.body}</p>
      </article>)}
      <label>{tr('写评论')}<textarea rows={3} value={comment} readOnly={op.busy || !!attempt.current} maxLength={6000}
        onChange={event => setComment(event.target.value)} /></label>
      <label><input type="checkbox" checked={restricted} disabled={op.busy || !!attempt.current}
        onChange={event => setRestricted(event.target.checked)} />{tr('仅作者和管理员可见')}</label>
      <button type="button" className="md-btn" disabled={op.busy || !!mode || !comment.trim()} onClick={() => op.run(sendComment)}>
        {tr('发表评论')}</button>
    </fieldset>
    {(op.error || comments.error) && <p role="alert">{op.error || comments.error}</p>}
  </section>
}

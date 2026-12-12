import React from 'react'
import { enc, request, useLongOperation, useOperation, useResource, write } from './teamApi.js'
import { tr } from './teamLocale.js'

// Keep only unsaved or in-flight notes when their detail view is closed.
const unsavedNotes = new Map()

export function hotRef(item) {
  return { url: item.url || '', id: String(item.id ?? ''), provider: item.provider || item.source || '' }
}

const detailText = item => typeof item === 'string' ? item : item?.text || item?.reason || item?.kind || ''
const sourceLabel = readBy => readBy === 'server' ? '原文由服务端读取' : readBy === 'member' ? '原文由你的宿主读取' : '原文未读取'

function HotAnalysisResult({ advice }) {
  const result = advice.result
  return <div>
    <p className="tm-prewrap">{detailText(result.summary)}</p>
    <small>{tr(result.category)} · {tr(advice.basis)} · {tr(sourceLabel(advice.readBy))}
      {advice.version && ' · T1 v' + advice.version}{advice.model && ' · ' + advice.model}</small>
    {[
      ['如何获取', result.howToGet], ['可借鉴的做法', result.highlights],
      ['与方向的匹配', result.directionFit], ['不适合的情况', result.notFitFor],
      ['建议的素材类型', result.suggestedMaterialKinds]
    ].filter(([, rows]) => rows?.length).map(([title, rows]) => <div key={title}>
      <strong>{tr(title)}</strong><ul>{rows.map((row, index) =>
        <li key={index}>{row?.direction && row.direction + ' · '}{detailText(row)}</li>)}</ul>
    </div>)}
  </div>
}

export function HotIdeaNotes(props) {
  const { base, me, row, item } = props
  const cacheKey = JSON.stringify([base, me.id, row?.id, item?.provider || item?.source, item?.id, item?.url])
  return <NoteEditor key={cacheKey} cacheKey={cacheKey} {...props} />
}

function NoteEditor({ cacheKey, base, revision, row, me, item, refresh, analysis }) {
  const own = !row || row.authorId === me.id
  const [revisionLocal, tick] = React.useReducer(value => value + 1, 0)
  const [note] = React.useState(() => unsavedNotes.get(cacheKey) || {
    text: '', saved: '', edit: null, audience: 'public', pending: null, flight: null, error: ''
  })
  const [, redraw] = React.useReducer(value => value + 1, 0)
  const { edit, text, saved, audience } = note
  const seeded = React.useRef(unsavedNotes.has(cacheKey))
  const leave = React.useRef(null)
  function changeText(value) {
    seeded.current = true
    note.text = value
    if (!note.checkRequired) note.error = ''
    if (note.flight || note.pending || note.conflict || note.checkRequired || value !== note.saved) unsavedNotes.set(cacheKey, note)
    else unsavedNotes.delete(cacheKey)
    redraw()
  }
  const analysisOp = useOperation()
  const runAnalysis = useLongOperation(base + '/hotspots/analysis', item ? { ref: hotRef(item) } : undefined)
  const [advice, setAdvice] = React.useState(null)
  const root = base + '/hotspots/idea-notes'
  const ideaUrl = id => base + '/ideas/' + enc(id) + '/hot-notes'
  const source = item && new URLSearchParams(hotRef(item))
  const list = useResource(row ? ideaUrl(row.id) : root + '?' + source, revision + '/' + revisionLocal)
  const results = useResource(row ? base + '/ideas/' + enc(row.id) + '/analyses' :
    item ? base + '/hotspots/analysis?' + source : '', revision)
  const latestAdvice = advice || results.value?.analysis || results.value?.items?.[0]
  const noteSuggestion = latestAdvice ? detailText(latestAdvice.result.summary) : analysis
  const records = list.value?.items || []
  const ideaId = row?.id || edit?.ideaId || list.value?.ideaId
  function select(selected) {
    const draft = selected?.draft || selected?.body || ''
    Object.assign(note, { edit: selected, text: draft, saved: draft, audience: selected?.body ? selected.visibility : 'public' })
    redraw()
    note.error = ''
  }
  React.useEffect(() => {
    if (seeded.current || !own || !list.value) return
    seeded.current = true
    const draft = list.value.items.find(note => note.authorId === me.id && note.draft)
    if (draft) select(draft)
  }, [own, list.value, me.id])

  // A failed draft survives closing the detail. Compare it with the stored note
  // before using its version again, including after a failed comparison read.
  async function compareLatest(conflictError) {
    if (note.reading) return
    note.reading = true
    note.checkRequired = true
    note.notify?.()
    try {
      const latest = (await request(ideaUrl(note.edit.ideaId))).items.find(item => item.id === note.edit.id)
      if (!latest) throw Error(tr('找不到这条笔记，已保留本地草稿'))
      note.conflict = latest.version !== note.edit.version ? latest : null
      note.checkRequired = false
      note.error = note.conflict ? '' : conflictError?.message || ''
      if (note.error) note.pending = null
    } catch (error) {
      note.error = error.message
    } finally {
      note.reading = false
      note.notify?.()
    }
  }
  function resolveConflict(keepLocal) {
    const remote = note.conflict
    const intent = note.pending?.payload
    note.conflict = null
    note.pending = null
    if (keepLocal) {
      note.edit = remote
      note.saved = remote.draft || remote.body || ''
      persist(intent?.finish === true, intent?.draft === undefined ? intent?.visibility : undefined)
    } else {
      select(remote)
      unsavedNotes.delete(cacheKey)
    }
  }
  function persist(finish = false, visibility) {
    if (note.conflict || note.checkRequired) return
    if (note.flight) return note.flight
    const draft = note.text
    unsavedNotes.set(cacheKey, note)
    note.error = ''
    note.flight = (async () => {
      if (!note.pending) {
        const key = crypto.randomUUID()
        const id = note.edit?.ideaId || ideaId
        if (!note.edit?.id) {
          const payload = { draft }
          if (!id) payload.ref = hotRef(item)
          note.pending = { url: id ? ideaUrl(id) : root, method: 'POST', payload, key }
        } else {
          note.pending = { url: ideaUrl(id) + '/' + enc(note.edit.id), method: 'PATCH', key,
            payload: visibility ? { version: note.edit.version, visibility } :
              { version: note.edit.version, draft, ...(finish ? { finish: true, visibility: note.audience } : {}) } }
        }
      }
      const attempt = note.pending
      const result = await write(attempt.url, attempt.method, attempt.payload, attempt.key)
      note.pending = null
      note.edit = { ...note.edit, ...result }
      if ('draft' in attempt.payload) note.saved = attempt.payload.draft
      if (attempt.payload.finish) {
        if (note.text === attempt.payload.draft) note.text = ''
        Object.assign(note, { saved: '', edit: null, audience: 'public' })
      }
      note.onSaved?.()
      if (attempt.method === 'POST') refresh()
    })().catch(async error => {
      if (error.status === 409 && note.edit?.id) {
        await compareLatest(error)
        return
      }
      if (error.status >= 400 && error.status < 500) note.pending = null
      note.error = error.message
    }).finally(() => {
      note.flight = null
      if (!note.conflict && !note.checkRequired && !note.error && note.text === note.saved) unsavedNotes.delete(cacheKey)
      note.notify?.()
      if (!note.notify && !note.error && note.text !== note.saved) persist()
    })
    note.notify?.()
    return note.flight
  }
  leave.current = () => {
    if (own && note.text !== note.saved && !note.error && (note.text.trim() || note.edit?.id)) persist()
  }
  React.useLayoutEffect(() => {
    note.notify = redraw
    note.onSaved = tick
    if (unsavedNotes.has(cacheKey) && note.edit?.id && !note.flight) compareLatest()
    else note.error = ''
    return () => {
      note.notify = null
      note.onSaved = null
      leave.current()
    }
  }, [note])
  React.useEffect(() => {
    if (!own || !list.value || note.conflict || note.checkRequired || note.flight || note.error) return
    // A lost finish/visibility receipt can leave a pending write even when the text is unchanged.
    if (!note.pending && (text === saved || (!text.trim() && !edit?.id))) return
    const timer = setTimeout(() => persist(), 650)
    return () => clearTimeout(timer)
  }, [own, list.value, note.conflict, note.checkRequired, note.flight, note.error, note.pending, text, saved, edit?.id])

  return <fieldset className="tm-hot-idea-notes">
    <legend>{tr('热点笔记')}</legend>
    {records.filter(record => record.body).map(record => <article key={record.id}>
      <small>{record.authorId} · {tr(record.visibility === 'public' ? '随灵感公开' : '仅自己可见')}</small>
      <p className="tm-prewrap">{record.body}</p>
      {own && record.authorId === me.id && <button type="button" className="md-btn is-small"
        disabled={!!note.conflict || note.checkRequired || !!note.flight || text !== saved || !!note.pending} onClick={() => select(record)}>{tr('编辑或改公开范围')}</button>}
    </article>)}
    {list.error && <p role="alert">{list.error}</p>}
    {row && results.value?.items?.map(saved => <HotAnalysisResult key={saved.id} advice={saved} />)}
    {own && <>
      {item && <div>
        <button type="button" className="md-btn is-small" disabled={analysisOp.busy}
          onClick={() => analysisOp.run(async () => {
            const result = await runAnalysis.run()
            setAdvice(result)
          })}>{tr('AI 辅助分析热点')}</button>
        {analysisOp.busy && <small role="status">{tr('正在分析…')}</small>}
        {analysisOp.error && <p role="alert">{analysisOp.error} · {tr('可以直接手写笔记')}</p>}
        {latestAdvice && <HotAnalysisResult advice={latestAdvice} />}
      </div>}
      <label>{tr('笔记草稿')}
        <textarea rows={4} maxLength={12000} value={text}
          onChange={event => { changeText(event.target.value) }} />
      </label>
      {noteSuggestion && <button type="button" className="md-btn is-small" onClick={() => {
        seeded.current = true
        changeText([note.text, noteSuggestion].filter(Boolean).join('\n\n').slice(0, 12000))
      }}>{tr('加入我的笔记')}</button>}
      {note.conflict && <div role="alert">
        <p>{tr('另一窗口已修改这条笔记。请核对上方本地草稿和下方版本后选择。')}</p>
        <p className="tm-prewrap">{note.conflict.draft || note.conflict.body}</p>
        <button type="button" className="md-btn" disabled={note.checkRequired || !!note.flight}
          onClick={() => resolveConflict(true)}>{tr('保留本地草稿并重试')}</button>
        <button type="button" className="md-btn" disabled={note.checkRequired || !!note.flight}
          onClick={() => resolveConflict(false)}>{tr('使用另一窗口的版本')}</button>
      </div>}
      {!note.conflict && !note.checkRequired && (text.trim() || edit?.body) && <div className="tm-tools">
        <label>{tr('完成后的可见范围')}
          <select value={audience} disabled={!!note.flight} onChange={event => { note.audience = event.target.value; redraw() }}>
            <option value="public">{tr('随灵感公开')}</option>
            <option value="private">{tr('仅自己可见')}</option>
          </select>
        </label>
        {edit?.body && audience !== edit.visibility && text === saved && <button type="button" className="md-btn"
          disabled={!!note.flight || !!note.pending} onClick={() => persist(false, audience)}>{tr('保存可见范围')}</button>}
        <button type="button" className="md-btn is-primary" disabled={!!note.flight || !edit?.id || !text.trim() || !!note.pending}
          onClick={() => persist(true)}>{tr('完成笔记')}</button>
      </div>}
      {note.flight && <small role="status">{tr('正在保存笔记…')}</small>}
      {!note.flight && !note.error && !note.conflict && !note.checkRequired && edit?.draft && text.trim() && text === saved && <small role="status">{tr('草稿已保存，仅自己可见')}</small>}
      {note.error && <div role="alert">{note.error}
        <button type="button" className="md-btn is-small" disabled={!!note.flight}
          onClick={() => note.checkRequired ? compareLatest() : persist()}>{tr('重试保存笔记')}</button>
      </div>}
    </>}
  </fieldset>
}

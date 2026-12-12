import React from 'react'
import { enc, useOperation, useResource, write } from './teamApi.js'
import { tr } from './teamLocale.js'

const tierNames = { small: '小', medium: '中', large: '大' }
const emptyForm = { instructions: '', prohibitions: '', reason: '' }

function CardVersions({ base, card, revision, refresh }) {
  const path = base + '/task-cards/' + enc(card.id)
  const detail = useResource(path, revision)
  const [form, setForm] = React.useState(emptyForm)
  const operation = useOperation()
  const retry = React.useRef(null)

  async function submit(action, body) {
    const fingerprint = JSON.stringify([action, body])
    if (retry.current?.fingerprint !== fingerprint) retry.current = { fingerprint, key: crypto.randomUUID() }
    try {
      await write(path + action, 'POST', body, retry.current.key)
      retry.current = null
      refresh()
    } catch (error) {
      if (error.status >= 400 && error.status < 500) retry.current = null
      throw error
    }
  }
  if (detail.error) return <p role="alert">{detail.error}</p>
  const value = detail.value
  if (!value) return <p>{tr('正在读取任务卡版本…')}</p>
  return <>
    <p>{tr('输入资料')} · {value.input}</p>
    <ul>{Object.entries(value.output).map(([stage, format]) => <li key={stage}><code>{stage}</code> · {format}</li>)}</ul>
    <table className="md-table">
      <thead><tr>{['版本', '修改理由', '创建人', '操作'].map(title => <th key={title}>{tr(title)}</th>)}</tr></thead>
      <tbody>{value.versions.map(version => <tr key={version.version}>
        <td>v{version.version}</td>
        <td>{version.reason || tr('初始版本')}
          <details>
            <summary>{tr('查看 AI 指令和禁止事项')}</summary>
            <p>{version.instructions}</p>
            <p>{version.prohibitions}</p>
          </details>
        </td>
        <td>{version.createdBy || tr('系统')}</td>
        <td>{version.version === value.version
          ? tr('生效中')
          : <button className="md-btn is-small" disabled={operation.busy}
            onClick={() => operation.run(() => submit('/activate', { version: version.version, expectedRevision: value.revision }))}>
            {tr('设为生效')}
          </button>}</td>
      </tr>)}</tbody>
    </table>
    <details>
      <summary>{tr('版本切换记录')}</summary>
      <ul>{value.activations.map(item => <li key={item.revision}>
        {item.fromVersion ? 'v' + item.fromVersion + ' → ' : ''}v{item.toVersion} · {item.actorId || tr('系统')}
      </li>)}</ul>
    </details>
    <form onSubmit={event => {
      event.preventDefault()
      operation.run(async () => {
        await submit('/versions', form)
        setForm(emptyForm)
      })
    }}>
      <fieldset>
        <legend>{tr('起草新版本')}</legend>
        <button type="button" className="md-btn is-small" onClick={() => {
          const current = value.versions.find(row => row.version === value.version)
          setForm({ ...emptyForm, instructions: current.instructions, prohibitions: current.prohibitions })
        }}>{tr('复制当前版本')}</button>
        {[['instructions', 'AI 指令'], ['prohibitions', '禁止事项'], ['reason', '修改理由']].map(([key, label]) =>
          <label key={key} className="md-field">{tr(label)}
            <textarea required={key !== 'reason'} maxLength={key === 'reason' ? 2000 : 8000}
              value={form[key]} onChange={event => setForm({ ...form, [key]: event.target.value })} />
          </label>)}
        <button className="md-btn" disabled={operation.busy}>{tr('保存候选版本')}</button>
      </fieldset>
    </form>
    {operation.error && <p role="alert">{operation.error}</p>}
  </>
}

export function TeamTaskCards({ base, revision, refresh, initialId }) {
  const catalog = useResource(base + '/task-cards', revision)
  const [opened, setOpened] = React.useState(initialId ? {[initialId]:true} : {})
  React.useEffect(() => {
    if (initialId && catalog.value) {
      setOpened(previous => ({...previous,[initialId]:true}))
      document.getElementById('team-task-card-' + initialId)?.scrollIntoView({block:'nearest'})
    }
  }, [initialId,catalog.value?.items.length])
  return <section aria-label={tr('AI 任务卡')}>
    <h3>{tr('AI 任务卡')}</h3>
    {catalog.error && <p role="alert">{catalog.error}</p>}
    {catalog.value?.items.map(card => <details key={card.id} id={'team-task-card-' + card.id} open={!!opened[card.id]} onToggle={event => {
      const visible = event.currentTarget.open
      setOpened(previous => ({ ...previous, [card.id]: visible }))
    }}>
      <summary>{card.id} · {card.name} · v{card.version}{card.tier && ' · ' + tr(tierNames[card.tier])}</summary>
      {card.stats.map(item => <p key={item.version}>
        v{item.version} · {tr('近 30 天')} · {item.runs} {tr('次运行')} · {tr('成功率')} {(item.successRate * 100).toFixed(0)}%
      </p>)}
      {opened[card.id] && <CardVersions base={base} card={card} revision={revision} refresh={refresh} />}
    </details>)}
  </section>
}

import React from 'react'
import { request, enc, useResource, useRetriedWrite } from './teamApi.js'
import { Dialog, IconButton } from './ui.jsx'
import todoStyles from './teamTodos.css'

export function TeamTodos({base,revision,refresh,navigate,open,blocked}) {
  const endpoint = base + '/todos'
  const data = useResource(endpoint,revision,30000)
  const op = useRetriedWrite()
  const readOp = useRetriedWrite()
  const button = React.useRef(null)
  const checkedInitial = React.useRef(false)
  const [panel,setPanel] = React.useState(false)
  const [notice,setNotice] = React.useState(false)
  const [seen,setSeen] = React.useState([])
  const items = data.value?.items ?? []
  const initial = items.filter(item => !item.seen && !seen.includes(item.key))

  function remember(keys) {
    if (!keys.length) return
    readOp.run(async () => {
      const result = await readOp.send(endpoint + '/seen','POST',{keys})
      setSeen(result.keys)
      refresh()
    })
  }

  React.useEffect(() => {
    if (!data.value || checkedInitial.current || blocked) return
    checkedInitial.current = true
    if (data.value.unseen) setNotice(true)
  }, [data.value,blocked])

  function closeNotice(show) {
    setNotice(false)
    setPanel(show)
    remember(initial.map(item => item.key))
    if (!show) button.current?.querySelector('button')?.focus()
  }

  function toggle() {
    if (!panel) remember(initial.map(item => item.key))
    setPanel(!panel)
  }

  function jump(item) {
    op.run(async () => {
      const {type,id,version} = item.target
      if (type === 'material') {
        const path = base + '/materials/' + enc(id)
        const current = await request(path)
        const row = version && current.version !== version ? await request(path + '/versions/' + enc(version)) : current
        open({type:'materials',row,snapshot:row !== current})
      } else if (type === 'demand') navigate('hotspots',{initialDemand:id})
      else if (type === 'settings') navigate('settings')
      else if (type === 'post') navigate('deliveries',{id})
      else if (type === 'proposal' && item.target.cardId && item.key.endsWith(':candidate-ready'))
        navigate('settings',{cardId:item.target.cardId})
      else navigate('insights',item.target)
      setPanel(false)
    })
  }

  return <div className="tm-todo-control" ref={button} onKeyDown={e => {
    if (e.key === 'Escape' && panel) {
      setPanel(false)
      button.current?.querySelector('button')?.focus()
    }
  }}>
    <style>{todoStyles}</style>
    <IconButton icon="list" label="待办" aria-expanded={panel} onClick={toggle} />
    {items.length > 0 && <span className="tm-todo-count" aria-label={items.length + ' 条待办'}>{items.length}</span>}
    {panel && <section className="tm-context-panel tm-todo-list" aria-label="待办事项">
      <strong>待办事项</strong>
      {(data.error || op.error || readOp.error) && <p role="alert">{data.error || op.error || readOp.error}</p>}
      {data.value && items.length === 0 && <p>当前没有待办。</p>}
      {items.map(item => <div key={item.key}>
        <button type="button" className="md-btn is-small" onClick={() => jump(item)}>{item.title}</button>
        {item.kind === 'material-old-feedback' && <button type="button" className="md-btn is-small"
          disabled={op.busy} onClick={() => op.run(async () => {
            await op.send(endpoint + '/complete','POST',{key:item.key})
            refresh()
          })}>标为已处理</button>}
      </div>)}
    </section>}
    {notice && <Dialog title="你有新的待办" onClose={() => closeNotice(false)}>
      <p>有 {initial.length} 条待办等你查看。</p>
      <div className="md-form-foot">
        <button type="button" className="md-btn" onClick={() => closeNotice(false)}>稍后查看</button>
        <button type="button" className="md-btn is-primary" onClick={() => closeNotice(true)}>查看待办</button>
      </div>
    </Dialog>}
  </div>
}

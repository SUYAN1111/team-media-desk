import React from 'react'
import { watchPageRefresh } from './teamActivity.js'
import { host, api, enc, useResource, request, write } from './teamApi.js'

export function PersonalNode({ ctx, team, userId, cache = '' }) {
  const recent = useResource(api + '/teams/' + enc(team.id) + '/personal-ai/latest', 0, 30000)
  const [imageAvailable, setAvailable] = React.useState(false)
  const [status, show] = React.useState('正在连接宿主模型')
  const identity = 'team-media:personal-workspace:' + JSON.stringify([cache, team.id, userId])
  const [allowImage, setImage] = React.useState(() => {
    try {
      return Boolean(userId && localStorage.getItem(identity + ':image') === '1')
    } catch {
      return false
    }
  })
  const [workspace, choose] = React.useState('')
  const [spaces, list] = React.useState([])
  const [attempt, retry] = React.useReducer((v) => v + 1, 0)
  React.useEffect(() => {
    let live = true
    request(host + '/workspaces')
      .then(({ items }) => {
        if (live) {
          list(items)
          let previous
          try {
            if (userId) previous = localStorage.getItem(identity)
          } catch {}
          if (items.some((w) => w.id === previous)) choose(previous)
          else if (items.length === 1) choose(items[0].id)
        }
      })
      .catch((e) => {
        if (live) show(e.message)
      })
    return () => {
      live = false
    }
  }, [identity, attempt])
  React.useEffect(() => {
    let live = true, connecting = false, sessionId
    async function connect() {
      if (connecting) return
      if (!workspace) {
        show('请选择工作区以启用个人 AI')
        return
      }
      connecting=true
      try {
        const runtime = ctx?.get?.('uiWorkspace')
        if (!runtime?.connectWorkspace) throw Error('请先在宿主中打开对话，或手动编辑稿件')
        sessionId ||= await runtime.connectWorkspace(workspace)
        if (!live) return
        const caps = await write(host + '/personal-ai/connect', 'POST', {
          workspaceId: workspace,
          teamId: team.id,
          sessionId,
          allowImage
        })
        if (live) setAvailable(caps.imageAvailable ?? caps.image)
        if (live)
          show(
            [caps.text && caps.model, caps.vision && '读图', caps.image && '生图']
              .filter(Boolean)
              .join(' · ') || '未启用模型，可手动创作。请配置宿主默认模型后重连'
          )
      } catch (e) {
        if (live) {
          setAvailable(false)
          show(sessionId ? e.message : '当前会话不可用，可手动创作。请在宿主配置默认模型并打开对话后重连。')
        }
      } finally {connecting=false}
    }
    const stop=watchPageRefresh(connect,30000)
    return ()=>{live=false;stop()}
  }, [team.id, workspace, attempt, ctx, allowImage])
  return (
    <div className="tm-personal-node">
      <small>我的 AI　{status}</small>
      {recent.value?.last && (
        <small>
          上次执行　{recent.value.last.model_label} ·{' '}
          {new Date(recent.value.last.completed_at).toLocaleString()}
        </small>
      )}
      {spaces.length > 1 && (
        <select
          aria-label="个人 AI 工作区"
          value={workspace}
          onChange={(e) => {
            const id = e.target.value
            choose(id)
            try {
              if (userId) localStorage.setItem(identity, id)
            } catch {}
          }}
        >
          <option value="">选择工作区</option>
          {spaces.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title}
            </option>
          ))}
        </select>
      )}
      {imageAvailable ? <label>
        <input
          type="checkbox"
          checked={allowImage}
          onChange={(e) => {
            const allowed = e.target.checked
            setImage(allowed)
            try {
              if (userId) localStorage.setItem(identity + ':image', allowed ? '1' : '0')
            } catch {}
          }}
        />
        允许使用我在当前宿主上的生图工具
      </label> : <small>未检测到生图工具，可在稿件里手动上传图片。</small>}
      <button type="button" className="md-btn is-small" onClick={retry}>重新连接</button>
    </div>
  )
}

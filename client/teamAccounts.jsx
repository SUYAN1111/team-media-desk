import React from 'react'
import { enc, useOperation, useResource, write } from './teamApi.js'

const labels = {
  impression_count: '曝光',
  like_count: '点赞',
  reply_count: '回复',
  retweet_count: '转帖',
  quote_count: '引用帖',
  bookmark_count: '收藏',
  views: '浏览',
  forwards: '转发'
}
const stamp = (time) => (time ? new Date(time).toLocaleString('zh-CN') : '尚无记录')

function Form({ submit, busy, action, children }) {
  return (
    <form
      className="tm-tools"
      onSubmit={(e) => {
        e.preventDefault()
        const form = e.currentTarget
        submit(Object.fromEntries(new FormData(form)), form)
      }}
    >
      {children}
      <button className="md-btn" disabled={busy}>{action}</button>
    </form>
  )
}
function Field({ label, name, secret = false, required = true, ...props }) {
  return (
    <label>
      {label}
      <input
        name={name}
        type={secret ? 'password' : 'text'}
        required={required}
        autoComplete="off"
        {...props}
      />
    </label>
  )
}

function TelegramLogin({ base, op, done }) {
  const [flow, setFlow] = React.useState(null)
  const [selected, setSelected] = React.useState([])
  const request = (step, fields, form) =>
    op.run(async () => {
      const path = base + '/collectors/telegram/login' + (step ? '/' + enc(flow.id) : '')
      const result = await write(path, 'POST', step ? { step, ...fields } : fields)
      form.reset()
      if (result.step === 'done') {
        setFlow(null)
        setSelected([])
        done('Telegram 团队采集已验通')
      } else setFlow(result)
    })
  if (!flow)
    return (
      <Form submit={(v, f) => request(null, v, f)} busy={op.busy} action="发送登录验证码">
        <Field label="Telegram 应用 api_id" name="apiId" inputMode="numeric" />
        <Field label="Telegram 应用 api_hash" name="apiHash" secret />
        <Field label="专用用户手机号（含国家码）" name="phone" placeholder="+86…" />
      </Form>
    )
  return (
    <div>
      {flow.step === 'channels' ? (
        <Form
          key="channels"
          busy={op.busy || !selected.length}
          action="验证消息并保存监测频道"
          submit={(fields, form) =>
            request('channels', { channels: selected.map((id) => ({ id, messageId: fields[id] })) }, form)
          }
        >
          {flow.channels.length === 0 && (
            <p>此用户没有可监测的广播频道。请让该账号加入频道，再重新登录。</p>
          )}
          {flow.channels.map((c) => (
            <div key={c.id}>
              <label>
                <input
                  type="checkbox"
                  checked={selected.includes(c.id)}
                  onChange={(e) =>
                    setSelected(
                      e.target.checked ? [...selected, c.id] : selected.filter((id) => id !== c.id)
                    )
                  }
                />
                {c.label}（{c.id}）
              </label>
              {selected.includes(c.id) && (
                <Field name={c.id} label="该频道真实样本消息号" inputMode="numeric" />
              )}
            </div>
          ))}
        </Form>
      ) : (
        <Form key={flow.step} busy={op.busy} action="继续验证" submit={(v, f) => request(flow.step, v, f)}>
          <Field
            label={flow.step === 'code' ? 'Telegram 发来的验证码' : 'Telegram 两步验证密码'}
            name="value"
            secret
          />
        </Form>
      )}
      <button className="md-btn"
        disabled={op.busy}
        onClick={() => {
          setFlow(null)
          setSelected([])
        }}
      >
        重新登录
      </button>
    </div>
  )
}

function TelegramChannel({ base, bot, op, done }) {
  const [step, setStep] = React.useState(null)
  if (!bot) return null
  if (!bot.configured) return <p>请管理员先连接团队 Telegram 机器人。</p>
  if (step) {
    return (
      <>
        <p>{step.needsCode
          ? `在机器人私聊里查看 8 位验证码，确认连接「${step.channelLabel}」。`
          : `打开机器人私聊，点「开始」后返回这里，领取「${step.channelLabel}」的验证码。`}</p>
        <a className="md-btn" target="_blank" rel="noopener noreferrer" href={step.url}>去 Telegram 确认</a>
        {step.needsCode ? (
          <Form busy={op.busy} action="验证并连接" submit={({ code }) => op.run(async () => {
            await write(base + '/connections/telegram/confirm', 'POST', { challengeId: step.challengeId, code })
            setStep(null)
            done('Telegram 频道已连接')
          })}>
            <Field label="机器人私聊的 8 位验证码" name="code" inputMode="numeric" pattern="[0-9]{8}" maxLength={8} autoComplete="one-time-code" />
          </Form>
        ) : (
          <button className="md-btn" disabled={op.busy} onClick={() => op.run(async () => {
            const result = await write(base + '/connections/telegram/confirm', 'POST', { challengeId: step.challengeId })
            if (!result.needsCode) throw new Error('未收到 Telegram 发码确认，请重试')
            setStep({ ...step, needsCode: true })
          })}>让机器人发验证码</button>
        )}
        <button className="md-btn" disabled={op.busy} onClick={() => { op.clear(); setStep(null) }}>重新选择频道</button>
        <small>此确认链接仅供本人使用，有效至 {stamp(step.expiresAt)}。</small>
      </>
    )
  }
  return (
    <>
      <p>在你管理的频道中，将 @{bot.username} 加为管理员并允许发帖，然后连接频道。</p>
      <Form busy={op.busy} action="连接我的频道" submit={(fields) => op.run(async () => {
        const challenge = await write(base + '/connections/telegram/start', 'POST', fields)
        setStep(challenge)
      })}>
        <Field label="目标频道 ID 或 @频道名" name="targetId" />
      </Form>
    </>
  )
}

function TeamPublisherSettings({ config, bot, op, mutate }) {
  const xForm = (
    <Form busy={op.busy} action="保存团队 X 应用" submit={(v, f) =>
      mutate('/accounts/team-x-app', 'PUT', v, '团队 X 应用已保存', f)}>
      <Field label="Client ID" name="clientId" />
      <Field label="Client Secret（机密应用必填）" name="clientSecret" secret required={false} />
    </Form>
  )
  const botForm = (
    <Form busy={op.busy} action="保存团队 Telegram 机器人" submit={(v, f) =>
      mutate('/accounts/telegram-bot', 'PUT', v, '团队 Telegram 机器人已连接', f)}>
      <Field label="团队机器人密钥" name="token" secret />
    </Form>
  )
  return (
    <>
      <header className="tm-wide-panel"><h3>团队发布设置</h3></header>
      <section className="md-tile tm-account-panel">
        <h4>团队 X 应用</h4>
        <p>在 <a href="https://console.x.com/" target="_blank" rel="noopener noreferrer">X 开发者工作台</a> 登记团队应用，开启用户授权和发帖权限，再将应用编号和密钥填入下方。</p>
        {config?.redirectUri
          ? <p>在 X 登记此回调地址 <code>{config.redirectUri}</code></p>
          : config && <p>请部署管理员先设置 X 回调地址，成员才能开始授权。</p>}
        {config?.configured ? <>
          <p>已保存应用 <code>{config.clientId}</code></p>
          <details>
            <summary>更换团队 X 应用</summary>
            <p>更换配置后，使用团队应用的成员需要重新授权。请重新填写完整凭据，只有公开应用可留空密钥。</p>
            {xForm}
          </details>
          <button className="md-btn" disabled={op.busy} onClick={() => {
            if (window.confirm('移除团队 X 应用？使用该应用的成员将需要重新连接。'))
              mutate('/accounts/team-x-app', 'DELETE', undefined, '已移除团队 X 应用')
          }}>移除团队 X 应用</button>
        </> : config && xForm}
      </section>
      <section className="md-tile tm-account-panel">
        <h4>团队 Telegram 机器人</h4>
        <p>在 <a href="https://t.me/BotFather" target="_blank" rel="noopener noreferrer">Telegram 的 @BotFather</a> 创建一个专供工作台使用的机器人，把密钥填在这里。请使用尚未接入其他收信程序的机器人。</p>
        {bot?.configured ? <>
          <p>已连接 @{bot.username}</p>
          <details>
            <summary>更换团队机器人</summary>
            <p>同一机器人更新密钥后可继续使用。换成另一个机器人会取消旧机器人尚未开始的排期，成员需要重新连接频道。</p>
            {botForm}
          </details>
          <button className="md-btn" disabled={op.busy} onClick={() => {
            if (window.confirm('移除团队 Telegram 机器人？通过该机器人安排且尚未开始的投递将被取消。'))
              mutate('/accounts/telegram-bot', 'DELETE', undefined, '已移除团队 Telegram 机器人')
          }}>移除团队机器人</button>
        </> : bot && botForm}
      </section>
    </>
  )
}

export function TeamAccounts({ base, revision, refresh, team }) {
  const accounts = useResource(base + '/accounts', revision)
  const connections = useResource(base + '/connections', revision)
  const telegramBot = useResource(base + '/accounts/telegram-bot', revision)
  const [url, setUrl] = React.useState(''),
    [message, notify] = React.useState('')
  const op = useOperation()
  React.useEffect(() => {
    if (!connections.value?.pendingX) return
    let active = true
    write(base + '/connections/x/complete', 'POST', {}).then(({connected}) => {
      if (!active) return
      if (connected) notify('X 账号已连接')
      refresh()
    }).catch(error => { if (active) notify(error.message) })
    return () => { active = false }
  }, [base, connections.value])
  const done = (msg) => {
    notify(msg)
    refresh()
  }
  function mutate(path, method, body, msg, form) {
    op.run(async () => {
      notify('')
      await write(base + path, method, body)
      form?.reset()
      done(msg)
    })
  }
  function authorizeX(scope = 'team', connectionId) {
    op.run(async () => {
      setUrl('')
      notify('')
      let popup
      try {
        popup = window.open('about:blank', '_blank')
        if (popup) popup.opener = null
      } catch {
        // Some Work hosts allow external links but block script-opened windows.
        popup = null
      }
      let auth
      try {
        auth = await write(base + '/connections/x/authorize', 'POST', { scope, connectionId })
      } catch (error) {
        popup?.close()
        throw error
      }
      if (popup && !popup.closed) {
        try {
          popup.location.replace(auth.url)
          return
        } catch {
          popup.close()
        }
      }
      setUrl(auth.url)
    })
  }
  const config = accounts.value?.teamX
  const bot = telegramBot.value
  const error = op.error || accounts.error || connections.error || telegramBot.error
  const readers = accounts.value?.collectors
  return (
    <section className="tm-account-grid">
      {error && <p role="alert">{error}</p>}
      {!error && message && <p role="status">{message}</p>}
      <section className="md-tile tm-account-panel">
      <h3>我的 X 发布连接</h3>
      {config && <p>{config.ready ? '前往 X 授权自己的账号，即可在工作台发帖或排期，费用计入团队应用。' : '请管理员先完成团队 X 应用和回调地址设置。'}</p>}
      <button className="md-btn is-primary" disabled={op.busy || !config?.ready} onClick={() => authorizeX()}>连接我的 X</button>
      {url && <p>请打开授权页，在 X 确认后返回工作台。 <a href={url} target="_blank" rel="noopener noreferrer">前往 X 同意授权</a></p>}
      </section>
      <section className="md-tile tm-account-panel">
      <h3>我的 Telegram 发布连接</h3>
      <TelegramChannel key={bot?.username || ''} base={base} bot={bot} op={op} done={done} />
      </section>
      <section className="md-tile tm-account-panel tm-wide-panel">
      <h3>我的发布目标</h3>
      {connections.value?.items.length === 0 && <p>尚无发布目标。</p>}
      <div className="tm-list">
        {connections.value?.items.map((c) => (
          <article key={c.id}>
            <strong>
              {c.platform === 'x' ? 'X @' : 'Telegram '}
              {c.label}
            </strong>{' '}
            <code>{c.targetId}</code>
            <p>
              {c.source === 'team' ? '团队接入' : '原个人连接'} · {c.needsAuthorization ? '需重新连接' : c.lastError || '已验证'} · 上次验证{' '}
              {stamp(c.checkedAt)}
            </p>
            <button className="md-btn"
              disabled={op.busy || c.needsAuthorization}
              onClick={() =>
                mutate('/connections/' + enc(c.id) + '/verify', 'POST', {}, '个人发布授权有效')
              }
            >
              验证连接
            </button>
            {c.platform === 'x' && c.needsAuthorization && (
              <button className="md-btn" disabled={op.busy || (c.source === 'team' && !config?.ready)}
                onClick={() => authorizeX(c.source === 'team' ? 'team' : 'personal', c.id)}>
                重新授权此 X 账号
              </button>
            )}
            <button className="md-btn"
              disabled={op.busy}
              onClick={() => {
                if (window.confirm(`解除工作台对「${c.label}」的发布连接？你在此目标尚未开始的排期也将取消，其他成员和目标可继续使用。`)) {
                  const result = c.platform === 'x'
                    ? <>工作台已断开此 X 账号。你也可以<a href="https://x.com/settings/connected_apps" target="_blank" rel="noopener noreferrer">在 X 管理已授权应用</a>。</>
                    : '已解除此目标在工作台的发布连接'
                  mutate('/connections/' + enc(c.id), 'DELETE', undefined, result)
                }
              }}
            >
              解除授权
            </button>
          </article>
        ))}
      </div>
      <button className="md-btn" disabled={op.busy} onClick={() => { setUrl(''); op.clear(); notify(''); refresh() }}>
        刷新授权状态
      </button>
      </section>
      {team.role === 'admin' && <TeamPublisherSettings config={config} bot={bot} op={op} mutate={mutate} />}
      {team.role === 'admin' && readers && (
        <>
          <header className="tm-wide-panel"><h3>团队数据采集</h3>
          <p>按原发布负责人记录成绩。以下连接供全队采集，只有管理员能配置。</p>
          </header>
          {['x', 'telegram'].map((platform) => {
            const r = readers.find((item) => item.platform === platform),
              title = platform === 'x' ? 'X' : 'Telegram'
            return (
              <section className="md-tile tm-account-panel" key={platform}>
                <h4>{title} 专用读取账号</h4>
                {r ? (
                  <>
                    <p>
                      凭据 •••• · 最近成功 {stamp(r.lastSuccess)} · 最近检查 {stamp(r.checkedAt)}
                    </p>
                    <p>
                      样本可读字段 {r.sampleFields.map((k) => labels[k]).join('、')}{' '}
                      {r.targets.map((t) => t.label + '（' + t.id + '）').join('、')}
                    </p>
                    {r.lastError && <p role="alert">{r.lastError}</p>}
                    <button className="md-btn"
                      disabled={op.busy}
                      onClick={() =>
                        mutate('/collectors/' + platform + '/verify', 'POST', {}, title + ' 团队连接已验通')
                      }
                    >
                      验证已保存连接
                    </button>
                    <button className="md-btn"
                      disabled={op.busy}
                      onClick={() =>
                        mutate('/collectors/' + platform, 'DELETE', undefined, title + ' 团队连接已撤销')
                      }
                    >
                      撤销采集连接
                    </button>
                  </>
                ) : (
                  <p>尚未配置</p>
                )}
                {platform === 'x' ? (
                  <Form
                    busy={op.busy}
                    action="验证样本并保存 X 读取连接"
                    submit={(v, f) => mutate('/collectors/x', 'PUT', v, 'X 团队只读连接已验通', f)}
                  >
                    <Field label="应用只读 Bearer Token" name="bearer" secret />
                    <Field label="真实公开样本帖号" name="postId" inputMode="numeric" />
                  </Form>
                ) : (
                  <TelegramLogin base={base} op={op} done={done} />
                )}
              </section>
            )
          })}
        </>
      )}
    </section>
  )
}

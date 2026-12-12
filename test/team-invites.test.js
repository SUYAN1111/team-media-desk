import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { makeApp } from '../service/app.ts'
import { embeddedPool, migrate } from '../service/db.ts'
import { setupInvites } from '../service/invitations.ts'

test('邀请只兑换一次，移出后旧会话和换机码均失效，重新启动不重置管理员',async t=>{
  const pool = await embeddedPool()
  t.after(()=>pool.end())
  await migrate(pool)
  const env = {TEAM_FIRST_INVITE:randomBytes(32).toString('hex')}
  await pool.query("INSERT INTO teams(id,name,timezone) VALUES('studio','既有团队','Asia/Shanghai')")
  await assert.rejects(setupInvites(pool,env), /独立的邀请团队库/)
  await pool.query("DELETE FROM teams WHERE id='studio'")
  const app = await makeApp(pool,await setupInvites(pool,env),{invitations:true})
  t.after(()=>app.close())
  const base='/v1/teams/studio'
  const request = (url,token,payload) => app.inject({
    url,headers:token?{authorization:'Bearer '+token}:{},method:payload?'POST':'GET',payload
  })
  const join = code=>request('/auth/join',null,{code,name:'示例'})
  const first = (await join(env.TEAM_FIRST_INVITE)).json()
  assert.equal(first.id,'owner')
  await setupInvites(pool,env)
  assert.equal((await join(env.TEAM_FIRST_INVITE)).statusCode,401)
  const invite = (await request(base+'/invites',first.token,{})).json()
  const pair = await Promise.all([join(invite.code),join(invite.code)])
  assert.deepEqual(pair.map(x=>x.statusCode).sort(),[200,401])
  const member = pair.find(x=>x.statusCode===200).json()
  assert.equal((await request(base+'/invites',member.token,{})).statusCode,403)
  assert.equal((await request(base+'/members',member.token)).statusCode,200)
  const replace = async()=> (await request(base+'/invites',first.token,{member:member.id})).json().code
  const next = (await join(await replace())).json()
  assert.equal(next.id,member.id)
  assert.equal((await request('/v1/me',member.token)).statusCode,401)
  const unused = await replace()
  assert.equal((await request(base+'/members/'+member.id+'/remove',first.token,{})).statusCode,200)
  assert.equal((await join(unused)).statusCode,401)
  assert.equal((await request(base+'/ideas',next.token,{title:'拒绝'})).statusCode,401)
  assert.equal((await request(base+'/members/'+member.id+'/admit',first.token,{})).statusCode,200)
  assert.equal((await request('/v1/me',next.token)).statusCode,401)
  const restored = (await join(await replace())).json()
  assert.equal(restored.id,member.id)
  assert.equal((await request('/v1/logout',restored.token,{})).statusCode,200)
  assert.equal((await request('/v1/me',restored.token)).statusCode,401)
  assert.equal((await pool.query('SELECT count(*)::int n FROM desk_sessions')).rows[0].n,1)
})

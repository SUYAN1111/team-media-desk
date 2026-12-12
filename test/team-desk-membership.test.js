import assert from 'node:assert/strict'
import { test } from 'node:test'
import { makeApp } from '../service/app.ts'
import { bootstrapTeam } from '../service/bootstrap-team.ts'
import { cloudbaseConfig } from '../service/cloudbase.ts'
import { embeddedPool, migrate } from '../service/db.ts'
import { visitorMembership, workVisitorVerifier } from '../service/work-visitor.ts'

// L13: Work identifies the person; the desk admin admits, removes and restores members.

const cloudEnv = {
  TEAM_MEDIA_CLOUDBASE:'1', DATABASE_URL:'postgres://test:fake@db.example.invalid/desk',
  S3_BUCKET:'desk-123456789', AWS_REGION:'ap-shanghai', S3_ENDPOINT:'https://cos.ap-shanghai.myqcloud.com',
  S3_ADDRESSING_STYLE:'virtual', AWS_ACCESS_KEY_ID:'fake', AWS_SECRET_ACCESS_KEY:'fake',
  TEAM_MEDIA_SECRET_KEY:Buffer.alloc(32, 1).toString('base64'),
  TEAM_BOOTSTRAP_ORG_ID:'org-test', TEAM_BOOTSTRAP_ADMIN_ID:'initial', TEAM_BOOTSTRAP_NAME:'Test team',
  WORK_ACCOUNT_ORIGIN:'https://accounts.example.invalid', WORK_VISITOR_APP_ID:'test-app', WORK_VISITOR_PUBLIC_KEY:'public-test'
}

test('CloudBase starts without an organization verifier and then manages members itself', () => {
  assert.equal(cloudbaseConfig(cloudEnv).membership,'desk')
  assert.equal(visitorMembership(cloudEnv),'desk')
  assert.throws(() => cloudbaseConfig({...cloudEnv,WORK_VISITOR_PUBLIC_KEY:''}), /WORK_VISITOR_PUBLIC_KEY/)
  const withVerifier = {...cloudEnv, WORK_PUBLICATIONS:'{"org-test":{"id":"publication","version":"0.3.0"}}',
    WORK_VISITOR_ORG_VERIFIERS:'{"org-test":"TEST_ORG_KEY"}', TEST_ORG_KEY:'private-verifier'}
  assert.equal(cloudbaseConfig(withVerifier).membership,'work')
  assert.equal(visitorMembership(withVerifier),'work')
})

test('desk mode asks Work only who the person is', async () => {
  const calls = []
  const prior = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    calls.push(String(url))
    assert.equal(options.headers['x-data-key'],'public-test')
    return new Response(JSON.stringify({user:{id:'person-1',name:'测试成员甲'}}), {status:200})
  }
  try {
    const identity = await workVisitorVerifier(cloudEnv)('ipd_ticket')
    assert.deepEqual(identity,{id:'person-1',teamIds:[],authMethod:'work-visitor',membership:'desk',name:'测试成员甲'})
    assert.deepEqual(calls,['https://accounts.example.invalid/api/data/v1/apps/test-app/run'])
  } finally { globalThis.fetch = prior }
})

test('join, approve, remove, rejoin, decline and restore through the desk roster', async () => {
  const db = await embeddedPool()
  await migrate(db)
  const team = 'org-desk'
  await bootstrapTeam(db, team, 'boss', 'Desk team', 'Asia/Shanghai')
  const names = {boss:'管理员', memberA:'测试成员甲', memberB:'测试成员乙'}
  const verify = async token => ({id:token, teamIds:[], authMethod:'work-visitor', membership:'desk', name:names[token]})
  const app = await makeApp(db, verify)
  const call = (who, method, url, payload) =>
    app.inject({method, url, payload, headers:{authorization:'Bearer ' + who}})
  const teamUrl = '/v1/teams/' + team
  try {
    // A newcomer is identified but has no team until approved.
    let me = (await call('memberA','GET','/v1/me')).json()
    assert.deepEqual(me.teams,[])
    assert.equal(me.membership,'desk')
    assert.deepEqual(me.joinRequests,[{teamName:'Desk team',status:'pending'}])
    assert.equal((await call('memberA','GET',teamUrl + '/members')).statusCode,403)

    let requests = (await call('boss','GET',teamUrl + '/join-requests')).json().items
    assert.deepEqual(requests.map(r => [r.id,r.name,r.status]),[['memberA','测试成员甲','pending']])

    // Only an admin can manage the roster.
    assert.equal((await call('boss','POST',teamUrl + '/members/memberA/admit')).statusCode,200)
    me = (await call('memberA','GET','/v1/me')).json()
    assert.deepEqual(me.teams,[{id:team,name:'Desk team',timezone:'Asia/Shanghai',role:'member'}])
    assert.equal(me.joinRequests,undefined)
    assert.equal((await call('memberA','GET',teamUrl + '/join-requests')).statusCode,403)
    assert.equal((await call('memberA','POST',teamUrl + '/members/boss/remove')).statusCode,403)
    assert.deepEqual((await call('boss','GET',teamUrl + '/join-requests')).json().items,[])

    // Promote, then remove: access ends at once, role falls back, offline delegation is withdrawn.
    assert.equal((await call('boss','PUT',teamUrl + '/members/memberA',{role:'admin'})).statusCode,200)
    assert.equal((await call('boss','POST',teamUrl + '/members/memberA/remove')).statusCode,200)
    assert.equal((await call('memberA','GET',teamUrl + '/members')).statusCode,403)
    const member = (await db.query('SELECT role,active FROM team_members WHERE team_id=$1 AND user_id=$2',[team,'memberA'])).rows[0]
    assert.deepEqual(member,{role:'member',active:false})
    const delegation = (await db.query('SELECT ciphertext FROM desk_delegations WHERE team_id=$1 AND user_id=$2',[team,'memberA'])).rows
    assert.deepEqual(delegation,[{ciphertext:null}])
    assert.equal((await call('boss','POST',teamUrl + '/members/boss/remove')).statusCode,409)

    // A removed person who connects again asks again; restoring makes them a plain member.
    me = (await call('memberA','GET','/v1/me')).json()
    assert.deepEqual(me.joinRequests,[{teamName:'Desk team',status:'pending'}])
    assert.equal((await call('boss','POST',teamUrl + '/members/memberA/admit')).statusCode,200)
    assert.equal((await call('memberA','GET','/v1/me')).json().teams[0].role,'member')

    // A declined request stays declined on reconnect until an admin restores it.
    await call('memberB','GET','/v1/me')
    assert.equal((await call('boss','POST',teamUrl + '/join-requests/memberB/reject')).statusCode,200)
    me = (await call('memberB','GET','/v1/me')).json()
    assert.deepEqual(me.joinRequests,[{teamName:'Desk team',status:'rejected'}])
    assert.equal((await call('boss','POST',teamUrl + '/join-requests/memberB/reject')).statusCode,404)
    assert.equal((await call('boss','POST',teamUrl + '/members/nobody/admit')).statusCode,404)
    assert.equal((await call('boss','POST',teamUrl + '/members/memberB/admit')).statusCode,200)
    assert.equal((await call('memberB','GET',teamUrl + '/members')).statusCode,200)

    const roster = (await call('boss','GET',teamUrl + '/members')).json().items
    assert.deepEqual(roster.map(p => [p.id,p.name,p.role,p.active]),
      [['boss','管理员','admin',true],['memberA','测试成员甲','member',true],['memberB','测试成员乙','member',true]])
  } finally {
    await app.close()
    await db.end()
  }
})

test('Work-organization mode keeps its grant sync and refuses desk roster changes', async () => {
  const db = await embeddedPool()
  await migrate(db)
  const team = 'org-work'
  await bootstrapTeam(db, team, 'boss', 'Work team', 'Asia/Shanghai')
  const app = await makeApp(db, async token => ({id:token, teamIds:[team]}))
  try {
    const me = (await app.inject({url:'/v1/me',headers:{authorization:'Bearer memberA'}})).json()
    assert.equal(me.teams[0].role,'member')
    assert.equal(me.membership,undefined)
    const res = await app.inject({method:'GET',url:'/v1/teams/' + team + '/join-requests',headers:{authorization:'Bearer boss'}})
    assert.equal(res.statusCode,409)
    assert.equal((await db.query('SELECT count(*)::int AS n FROM desk_join_requests')).rows[0].n,0)
  } finally {
    await app.close()
    await db.end()
  }
})

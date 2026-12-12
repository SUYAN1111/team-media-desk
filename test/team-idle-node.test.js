import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as flush, setTimeout as sleep } from 'node:timers/promises'
import { startWorkNode } from '../src/work-model-node.js'

test('个人节点默认休眠，请求唤醒，三分钟到期后 30 分钟没有 claim',async t=>{
  t.mock.timers.enable({apis:['Date'],now:0})
  const claims=[]
  const node=await startWorkNode({
    userId:'owner',teamId:'T',sessionId:'session',workspaceId:'space',active:()=>true,
    runtime:{identity:async()=> 'owner',generation:()=>1,validSession:()=>true,capabilities:async()=>({text:true})},
    async request(path) {
      assert.ok(path.endsWith('/personal-ai/claim'))
      claims.push(Date.now())
      return Response.json({task:null})
    }
  })
  async function forward(ms) {t.mock.timers.tick(ms);await flush()}
  try {
    await forward(30*60000)
    assert.deepEqual(claims,[])
    await node.ready()
    assert.deepEqual(claims,[30*60000])
    await forward(2200)
    await sleep(2350)
    assert.equal(claims.length,2)
    await forward(180000)
    await sleep(2350)
    const count=claims.length
    await forward(30*60000)
    await sleep(2350)
    assert.equal(claims.length,count)
    node.wake()
    await flush()
    assert.equal(claims.length,count+1)
  } finally {
    node.stop()
    await flush()
  }
})

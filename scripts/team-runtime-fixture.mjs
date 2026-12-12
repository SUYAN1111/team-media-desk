import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Pool } from 'pg'

export async function checkReleaseEntrypoints(pool, databaseUrl, port) {
  // A separate, empty DB keeps package startup independent of the restore fixture.
  await pool.query('CREATE DATABASE desk_runtime_qa')
  const url=new URL(databaseUrl)
  url.pathname='/desk_runtime_qa'
  const env={...process.env,DATABASE_URL:url.href,WORK_VERIFY_URL:'https://127.0.0.1/qa-unused',TEAM_WECOM_BOTS:'[]',PORT:String(port),HOST:'127.0.0.1'}
  const db=new Pool({connectionString:url.href})
  const script=name=>fileURLToPath(new URL('../dist/'+name+'.mjs',import.meta.url))
  const children=[]
  async function ready(check) {
    for (let i=0;i<240;i++) {
      if(children.some(c=>c.exitCode!==null)) throw Error('发布包进程提前退出')
      if(await check()) return
      await wait(100)
    }
    throw Error('等待发布包启动超时')
  }
  const launch=name=>children.push(spawn(process.execPath,[script(name)],{env,windowsHide:true,stdio:'ignore'}))
  try {
    launch('service')
    await ready(async()=>{try{return (await (await fetch('http://127.0.0.1:'+port+'/health')).json()).ok===true}catch{return false}})
    await db.query("INSERT INTO desk_oauth(state,verifier,team_id,owner_id,expires_at) VALUES('runtime-check','unused','compiled','first',now()-interval '1 day')")
    launch('worker')
    await ready(async()=>(await db.query("SELECT 1 FROM desk_oauth WHERE state='runtime-check'")).rowCount===0)
    await promisify(execFile)(process.execPath,[script('bootstrap'),'compiled','first','Runtime test'],{env,windowsHide:true})
    assert.equal((await db.query("SELECT role FROM team_members WHERE team_id='compiled' AND user_id='first'")).rows[0].role,'admin')
    console.log('PASS production release entrypoints: service health, live worker DB maintenance, first administrator creation')
  } finally {
    for(const child of children) {
      if(child.exitCode===null && child.signalCode===null) {
        const ended=once(child,'exit')
        child.kill()
        await ended
      }
    }
    await db.end()
  }
}

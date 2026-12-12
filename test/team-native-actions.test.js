import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runTeamNativeAction, teamNativeActions, teamNativeActionHelp } from '../src/team-native-actions.js'

function fixture(routes={}) {
  const calls=[]
  const run=(action,input={},grant={},readOnly=true)=>runTeamNativeAction({action,input,grant,readOnly,
    request(path,options) {
      calls.push([path,options.method??'GET',options.body&&JSON.parse(options.body)])
      assert.ok(Object.hasOwn(routes,path),'unexpected request '+path)
      return Response.json(routes[path])
    }
  })
  return {calls,run}
}

test('Work help omits all 15 retired actions and the dispatcher rejects each before a request',async()=>{
  const retired=['create_draft','update_draft','set_draft_progress','generate','generation_status','revise_visuals','redraw',
    'archive_draft','set_format','list_deliveries','reschedule_delivery','cancel_delivery','prepare_delivery','read_metrics','record_metric']
  const {run,calls}=fixture()
  assert.deepEqual(Object.keys((await run('help')).actions),teamNativeActions)
  for (const action of retired) {
    assert.ok(!teamNativeActions.includes(action))
    assert.ok(!teamNativeActionHelp.split('\n').some(line=>line.startsWith(action+' ')))
    await assert.rejects(run(action,{}, {},false),/不允许此动作/)
  }
  assert.deepEqual(calls,[])
})

test('Work reads todos, five reviews, own issues, saved recommendations and filtered posts with GET only',async()=>{
  const recommendation={id:'rec',items:[{id:'chosen',reason:'适用于文案'}],tryNew:[]}
  const {run,calls}=fixture({
    '/todos':{items:['todo']},'/reviews?limit=5':{items:['review']},'/issues?mine=1':{items:['issue']},
    '/makings/mine':{items:[{id:'making',title:'创作',format:'copy',draftId:'private',recommendation},{id:'no-rec'}]},
    '/posts?owner=a&platform=x':{rows:[{id:'post'}]},'/calendar?month=2026-11':{items:[{id:'post'}]}
  })
  assert.deepEqual(await run('list_todos'),{items:['todo']})
  assert.deepEqual(await run('read_reviews'),{reviews:['review'],issues:['issue']})
  assert.deepEqual(await run('view_recommendations'),{items:[{id:'making',title:'创作',format:'copy',recommendation}]})
  assert.deepEqual(await run('list_posts',{authorId:'a',platform:'x'}),{rows:[{id:'post'}]})
  assert.deepEqual(await run('published_calendar',{month:'2026-11'}),{items:[{id:'post'}]})
  assert.deepEqual(calls.map(([path,method])=>[path,method]),[
    ['/todos','GET'],['/reviews?limit=5','GET'],['/issues?mine=1','GET'],['/makings/mine','GET'],
    ['/posts?owner=a&platform=x','GET'],['/calendar?month=2026-11','GET']
  ])
})

test('Work draft reads share the selected passage grant and cannot list or open other drafts',async()=>{
  const draft={id:'draft-a',body:'保留原稿',version:7}
  const {run,calls}=fixture({'/drafts/draft-a':draft,'/drafts/draft-a/selection':{body:'替换原稿'}})
  const grant={draftId:'draft-a',version:7,start:0,end:2,selectedText:'保留'}
  for (const action of ['read_draft','read_record']) {
    await assert.rejects(run(action,{collection:'drafts',id:'draft-a'}),/选中/)
    await assert.rejects(run(action,{collection:'drafts',id:'draft-b'},grant),/选中/)
    await assert.rejects(run(action,{collection:'drafts',version:1},grant),/选中/)
    assert.deepEqual(await run(action,{collection:'drafts'},grant),draft)
  }
  assert.deepEqual(await run('read_draft',{}, {draftId:'draft-a',allowDraftRead:true}),draft)
  await assert.rejects(run('replace_selection',{replacement:'替换'},{draftId:'draft-a',allowDraftRead:true},false),/选中/)
  await assert.rejects(run('list_records',{collection:'drafts'},grant),/记录类型/)
  await assert.rejects(run('replace_selection',{id:'draft-b',replacement:'别的'},grant,false),/选中/)
  await assert.rejects(run('replace_selection',{replacement:'替换'},grant),/只读/)
  assert.deepEqual(await run('replace_selection',{replacement:'替换',start:2},grant,false),{body:'替换原稿'})
  assert.deepEqual(calls,[
    ['/drafts/draft-a','GET',undefined],['/drafts/draft-a','GET',undefined],
    ['/drafts/draft-a','GET',undefined],
    ['/drafts/draft-a/selection','POST',{version:7,start:0,end:2,selectedText:'保留',replacement:'替换'}]
  ])
})

test('Work open_creation validates optional idea visibility and only returns navigation',async()=>{
  const {run,calls}=fixture({'/makings/ideas/i1/prefill':{title:'已有灵感'}})
  const opened=await run('open_creation',{brief:'  做图文  ',format:'post',ideaId:'i1'},{teamId:'team-a'})
  assert.deepEqual(opened.navigation,{tab:'create',creation:{brief:'做图文',format:'post',ideaId:'i1'}})
  assert.equal(opened.teamId,'team-a')
  assert.equal(opened.message,'已为你填好，点此打开团队社媒工作台')
  assert.deepEqual((await run('open_view',{tab:'accounts'})).navigation,{tab:'settings'})
  for (const input of [{brief:''},{brief:'x',format:'script'},{brief:'x',ideaId:'a/b'}])
    await assert.rejects(run('open_creation',input))
  assert.deepEqual(calls,[['/makings/ideas/i1/prefill','GET',undefined]])
})

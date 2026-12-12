const idleMs=5*60000
const inputs=['pointermove','pointerdown','keydown','touchstart','wheel','scroll']

export function createPageActivity(doc,win,clock=Date.now) {
  const listeners=new Set()
  let lastInput, timer, awake
  function update() {
    win.clearTimeout(timer)
    const visible=doc.visibilityState==='visible'
    const remaining=lastInput+idleMs-clock()
    const active=visible && remaining>0
    if (active!==awake) {
      awake=active
      for (const run of listeners) run(active)
    }
    if (active && listeners.size) timer=win.setTimeout(update,remaining)
  }
  function input() {
    if (doc.visibilityState!=='visible') return
    lastInput=clock()
    if (!awake) update()
  }
  function visibility() {
    if (doc.visibilityState==='visible') lastInput=clock()
    update()
  }
  return function subscribe(listener) {
    if (!listeners.size) {
      lastInput=clock()
      awake=undefined
      doc.addEventListener('visibilitychange',visibility)
      for (const event of inputs) win.addEventListener(event,input,{capture:true,passive:true})
      listeners.add(listener)
      update()
    } else {
      listeners.add(listener)
      listener(awake)
    }
    return ()=>{
      listeners.delete(listener)
      if (listeners.size) return
      win.clearTimeout(timer)
      doc.removeEventListener('visibilitychange',visibility)
      for (const event of inputs) win.removeEventListener(event,input,true)
    }
  }
}

let pageActivity
export function observePageActivity(listener) {
  pageActivity ??= createPageActivity(document,window)
  return pageActivity(listener)
}

export function watchPageRefresh(load,interval=0,onActivity) {
  let timer, wasActive=false
  const stop=observePageActivity(active=>{
    clearInterval(timer)
    onActivity?.(active)
    if (!active) {wasActive=true;return}
    load(wasActive?'resume':'initial')
    wasActive=true
    if (interval) timer=setInterval(()=>load('timer'),interval)
  })
  return ()=>{
    stop()
    clearInterval(timer)
  }
}

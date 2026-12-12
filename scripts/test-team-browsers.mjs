import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const suites = ['browser','members','hotspots','hot-notes-browser','discovery-delivery','material-library','material-card-browser','content','idea-derivations','wecom-form','draft-authoring','publish','analytics','task-cards-browser','creation-browser','posts-browser','evaluation-browser','reviews-browser','daily-browser','navigation-browser','idle-browser','desk-members-browser']
if (process.env.TEAM_CAPTURE_BASELINE === '1') suites.push('capture-baseline')
for (const suite of suites) {
  console.log('Edge · '+suite)
  await new Promise((ok, fail) => {
    const path = fileURLToPath(new URL((suite === 'capture-baseline' ? './' : './test-team-') + suite + '.mjs',import.meta.url))
    const child = spawn(process.execPath,['--import','tsx',path],{stdio:'inherit',windowsHide:true})
    child.once('error',fail)
    child.once('exit',code => code===0 ? ok() : fail(Error(suite+' exited '+code)))
  })
}

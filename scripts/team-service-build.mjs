import { build } from 'esbuild'
import { copyFile, readdir } from 'node:fs/promises'

await build({
  entryPoints: {
    service:'service/main.ts', recover:'service/recover.ts', worker:'service/runner.ts', bootstrap:'service/bootstrap.ts',
    ...(process.argv.includes('--server-only') ? {} : { 'demo-server':'service/demo.ts', personal:'service/personal.ts' })
  },
  bundle:true, platform:'node', target:'node22', format:'esm', packages:'external',
  outdir:'dist', outExtension:{'.js':'.mjs'}, legalComments:'none'
})
for (const name of await readdir('service')) {
  if (name.endsWith('.sql')) await copyFile('service/'+name,'dist/'+name)
}

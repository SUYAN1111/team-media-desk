import {randomBytes} from 'node:crypto'
import {readFile,writeFile} from 'node:fs/promises'
const example = await readFile(new URL('./.env.example',import.meta.url),'utf8')
const config = example.replace(/^(POSTGRES_PASSWORD|TEAM_MEDIA_SECRET_KEY|TEAM_FIRST_INVITE)=$/gm,
  (_,key)=>key+'='+randomBytes(32).toString(key==='TEAM_MEDIA_SECRET_KEY'?'base64':'hex'))
await writeFile('.env',config,{flag:'wx',mode:0o600})
console.log('已创建 .env。请妥善保管，首次管理员使用其中的 TEAM_FIRST_INVITE。')

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runLocalAgent } from '../scripts/agent.ts'
import { findExecutable } from '../server/media.ts'
import { canonicalPath, winBaseEnv, writeNodeStub } from './helpers.ts'

const codex = findExecutable('codex')

// Run the actual CLI against a local deterministic Responses endpoint with
// only synthetic evidence, an empty Git repo, no credentials and no tool calls.
test('Codex CLI accepts the production flags, stdin prompt and image attachments', {
  skip: codex ? false : 'Codex CLI not installed', timeout: 35_000,
}, async t => {
  const root = await canonicalPath(await mkdtemp(join(tmpdir(), 'repro-codex-wire-')))
  const home = join(root, 'home'), repo = join(root, 'repo')
  const config = join(home, '.codex')
  await mkdir(config, { recursive: true, mode: 0o700 })
  const env = { ...winBaseEnv(), PATH: process.env.PATH, HOME: home, USERPROFILE: home, CODEX_HOME: config, XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, 'data'), LOCALAPPDATA: join(home, 'data'), APPDATA: join(home, 'data'),
    TMPDIR: root, TEMP: root, TMP: root, NO_PROXY: '127.0.0.1,localhost' }
  execFileSync('git', ['init', '--quiet', '--template=', repo], {env})
  const requests: string[] = []
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/responses' || req.method !== 'POST') {
      res.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push(Buffer.concat(chunks).toString('utf8'))
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const item = {
      id: 'msg_test', type:'message', role:'assistant', phase:'final_answer', status:'completed',
      content:[{type:'output_text', text:'Synthetic review complete.', annotations:[]}],
    }
    const events = [
      {type:'response.created',response:{id:'resp_test',status:'in_progress',output:[]}},
      {type:'response.output_item.added',output_index:0,item:{...item,content:[],status:'in_progress'}},
      {type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:item.content[0].text},
      {type:'response.output_item.done',output_index:0,item},
      {type:'response.completed',response:{id:'resp_test',status:'completed',output:[item]}},
    ]
    for (const [sequence_number, event] of events.entries()) {
      res.write('event: ' + event.type + '\ndata: ' + JSON.stringify({...event, sequence_number}) + '\n\n')
    }
    res.end()
  })
  t.after(async () => {
    server.close()
    server.closeAllConnections()
    await rm(root, {recursive:true,force:true, maxRetries: 5, retryDelay: 50})
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const endpoint = 'http://127.0.0.1:' + address.port + '/v1'
  // Insert test-only provider overrides while preserving every production argument.
  const extra = [
    '-c','model_provider="fixture"',
    '-c','model_providers.fixture={name="Repro fixture", base_url="' + endpoint + '", wire_api="responses", request_max_retries=0, stream_max_retries=0}',
    '-c','analytics.enabled=false','-c','check_for_update_on_startup=false',
  ]
  const wrapper = writeNodeStub(root, 'offline-cli', [
    'const {spawnSync}=require("node:child_process")',
    'const argv=process.argv.slice(2)',
    'const options=' + JSON.stringify(extra),
    'const env=' + JSON.stringify(env),
    'if(argv.shift()!=="exec") process.exit(23)',
    'const target=' + JSON.stringify(codex!),
    'const isBatch=process.platform==="win32"&&/\\.(cmd|bat)$/i.test(target)',
    'const result=isBatch?spawnSync("cmd.exe",["/d","/s","/c",target, "exec",...options,...argv],{env,stdio:["inherit","inherit","pipe"],timeout:18000,windowsHide:true}):spawnSync(target,["exec",...options,...argv],{env,stdio:["inherit","inherit","pipe"],timeout:18000})',
    'if(result.status!==0)require("node:fs").writeFileSync(' + JSON.stringify(join(root,'error.txt')) + ',result.stderr || "CLI failed")',
    'process.exit(result.status ?? 1)',
  ].join('\n'))
  const video = join(root, 'example.mp4')
  await copyFile('public/example.mp4', video)
  const time = new Date().toISOString()
  const result = await runLocalAgent({repo,project:'Demo',apply:false,model:'gpt-6.3-astra'}, {
    id:'demo',createdAt:time, updatedAt:time, sharedAt:null, notes:'Check the quantity.', markers:[{atMs:2400,text:'Click'}],
    project:'Demo',width:1280,height:720, title:'Cart',source:'screen',status:'draft', durationMs:12000,
    hasAudio:true,transcriptState:'ready',transcript:[{atMs:100,text:'Start here.'}],error:null,reply:null,
  },video,AbortSignal.timeout(22_000),wrapper).catch(async error=>{
    const {readFile}=await import('node:fs/promises')
    const diagnostic=await readFile(join(root,'error.txt'),'utf8').catch(()=> '')
    const cause=diagnostic.split('\n').filter(line => /^(error|Error|failed to|WARNING:)/i.test(line)).slice(0,3).join(' ')
    assert.fail(error.message+' '+cause.slice(0,350))
  })
  assert.equal(requests.length,1)
  const request=JSON.parse(requests[0])
  assert.equal(request.model, 'gpt-6.3-astra')
  assert.ok(requests[0].includes('Check the quantity.'))
  assert.ok(requests[0].includes('full local MP4 at'))
  assert.equal((requests[0].match(/"type":"input_image"/g) ?? []).length, 3)
  assert.equal(result,'Synthetic review complete.')
})

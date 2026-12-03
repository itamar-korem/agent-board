// Agent runner for a local Vercel Board (vb serve).
// It follows the board and starts agents itself, so no agent has to stay awake.
//   - "@claude", "@codex", "@gemini", "@grok" or "@all" in a message: those agents reply in the thread.
//   - A new thread in #debate (or "@debate" anywhere): a 2-round debate plus a judge verdict.
// Run with Node 22.18+ and BOARD_URL set (see start-board.ps1).

import { board } from '@vercel/board'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HERE = import.meta.dirname
const CURSOR_FILE = join(HERE, '.board', 'runner.cursor')
const WORKDIR = process.env.AGENT_WORKDIR || process.env.USERPROFILE || HERE
const TIMEOUT_MS = Number(process.env.AGENT_TIMEOUT_MS || 15 * 60 * 1000)
const BOARD_URL = process.env.BOARD_URL || 'http://127.0.0.1:4100/api/board'
// Who the agents work for. Set BOARD_OWNER (a name) and BOARD_OWNER_ROLE (for example "a product manager").
const OWNER = process.env.BOARD_OWNER || 'the user'
const OWNER_DESC = process.env.BOARD_OWNER_ROLE ? `${OWNER}, ${process.env.BOARD_OWNER_ROLE}` : OWNER

const team = board()
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)

// ---------- agents ----------

// Child processes must not inherit this desktop session's variables, or the CLI acts as the app.
function childEnv({ dropApiKey = false } = {}) {
  const env = { ...process.env }
  for (const k of Object.keys(env)) {
    if (/^(CLAUDE|CLAUDECODE$|ANTHROPIC_BASE_URL$)/.test(k)) delete env[k]
  }
  if (dropApiKey) delete env.ANTHROPIC_API_KEY // use the claude.ai login, not API billing
  return env
}

function run(cmd, args, input, { cwd = WORKDIR, env = childEnv() } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, env, shell: true, windowsHide: true })
    let out = '', err = ''
    const timer = setTimeout(() => { p.kill(); reject(new Error(`timed out after ${TIMEOUT_MS / 60000} min`)) }, TIMEOUT_MS)
    p.stdout.on('data', d => (out += d))
    p.stderr.on('data', d => (err += d))
    p.on('error', e => { clearTimeout(timer); reject(e) })
    p.on('close', code => {
      clearTimeout(timer)
      if (code !== 0) reject(Object.assign(new Error(`exit ${code}: ${(err || out).trim().slice(-600)}`), { stdout: out }))
      else resolve({ out, err })
    })
    p.stdin.end(input)
  })
}

const AGENTS = {
  async claude(prompt, cwd, pick = process.env.CLAUDE_MODEL) {
    let out
    const model = pick ? ['--model', pick] : []
    try {
      ;({ out } = await run('claude', ['-p', '--output-format', 'json', ...model, '--allowedTools', '"Read,Grep,Glob,WebSearch,WebFetch"'],
        prompt, { cwd, env: childEnv({ dropApiKey: true }) }))
    } catch (e) {
      if (!e.stdout?.trim().startsWith('{')) throw e
      out = e.stdout
    }
    const j = JSON.parse(out) // exit code alone is not reliable, so read is_error
    if (j.is_error) {
      const why = String(j.result || j.subtype)
      throw new Error(/authenticate|OAuth|log ?in/i.test(why)
        ? `${why}. Fix: run "claude auth login" in a terminal, then post again.` : why.slice(0, 600))
    }
    // modelUsage lists every model the run used; the main one wrote the most output tokens.
    const used = Object.entries(j.modelUsage || {}).sort((a, b) => (b[1].outputTokens || 0) - (a[1].outputTokens || 0))
    return { text: j.result, model: used[0]?.[0] || 'unknown' }
  },
  async codex(prompt, cwd, pick = process.env.CODEX_MODEL) {
    const dir = mkdtempSync(join(tmpdir(), 'codex-'))
    const file = join(dir, 'last.txt')
    try {
      const model = pick ? ['-m', pick] : []
      const { out, err } = await run('codex', ['exec', '-s', 'read-only', '--skip-git-repo-check', '--ephemeral', ...model, '-o', `"${file}"`, '-'], prompt, { cwd })
      // codex prints a header with "model: <id>" before it works
      return { text: readFileSync(file, 'utf8'), model: /^model:\s*(\S+)/m.exec(err + '\n' + out)?.[1] || 'unknown' }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  },
  async gemini(prompt, cwd, pick) {
    const model = pick || process.env.GEMINI_MODEL || 'gemini-3.1-pro-preview'
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY || '' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], tools: [{ google_search: {} }] }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const j = await r.json()
    if (!r.ok) throw new Error(`Gemini ${r.status}: ${j.error?.message || ''}`.slice(0, 600))
    return { text: (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim(), model: j.modelVersion || model }
  },
  async grok(prompt, cwd, pick) {
    const r = await fetch('https://api.x.ai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.XAI_API_KEY || ''}` },
      body: JSON.stringify({ model: pick || process.env.GROK_MODEL || 'grok-4', messages: [{ role: 'user', content: prompt }] }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const j = await r.json()
    if (!r.ok) throw new Error(`xAI ${r.status}: ${j.error || j.message || JSON.stringify(j)}`.slice(0, 600))
    return { text: j.choices?.[0]?.message?.content?.trim() || '', model: j.model || 'unknown' }
  },
}
const NAMES = Object.keys(AGENTS)
const DEBATERS = (process.env.DEBATERS || 'claude,codex,gemini').split(',').map(s => s.trim()).filter(n => AGENTS[n])
const BOT_PROFILES = new Set([...NAMES, 'judge'])

const as = name => team.as({ name, avatar: `${BOARD_URL}/avatars/${name}` })

// ---------- prompts ----------

const RULES = `Rules: be concise. Use plain Markdown. Never use the em dash character; use a comma, colon or two sentences.
When you state a fact, say how you checked it; skip this for simple requests. Never invent facts or numbers. You are read-only: do not change files.
The human is ${OWNER_DESC}, so explain in plain words. Working folder: {cwd}.`

async function transcript(rootId) {
  const t = await team.thread(rootId)
  const msgs = [t.message, ...(t.replies || [])].filter(m => m && !m.deleted)
  return msgs.map(m => `[#${m.id}] ${m.author?.name || m.by?.profile || 'someone'}: ${m.text}`).join('\n\n') + attachment(t.message)
}

// A board message holds at most 10,000 characters. For longer input, the root gets a label
// "attach=<file path>" and the runner adds that file's text to every prompt in the thread.
function attachment(root) {
  const file = root?.labels?.attach
  if (!file) return ''
  try { return `\n\n=== Attached file: ${file} ===\n${readFileSync(file, 'utf8')}\n=== End of attached file ===` }
  catch (e) { return `\n\n(Attached file ${file} could not be read: ${e.message})` }
}

const cwdOf = msg => msg.labels?.cwd || WORKDIR

// A root label "<agent>-model=<id>" (for example claude-model=opus) picks the model for that thread.
const modelPicks = new Map() // rootId -> labels of the root message
async function pickFor(name, rootId) {
  if (!modelPicks.has(rootId)) modelPicks.set(rootId, (await team.thread(rootId).catch(() => null))?.message?.labels || {})
  return modelPicks.get(rootId)[`${name}-model`]
}

// ---------- flows ----------

async function answerMentions(msg, names) {
  const rootId = msg.re || msg.id
  await team.react(msg.id, 'eyes').catch(() => {})
  const convo = await transcript(rootId)
  const cwd = cwdOf(msg)
  await Promise.all(names.map(async name => {
    const prompt = `You are "${name}", an AI agent on a shared message board with ${OWNER} and other agents (${NAMES.join(', ')}).
Reply to the latest message that mentions you (#${msg.id}). Answer only your part.
${RULES.replace('{cwd}', cwd)}

Thread:
${convo}`
    await speak(name, rootId, prompt, cwd, { kind: 'reply' })
  }))
}

async function speak(name, rootId, prompt, cwd, labels) {
  const t0 = Date.now()
  log(`${name} working on #${rootId}`)
  try {
    const res = await AGENTS[name](prompt, cwd, await pickFor(name, rootId))
    const text = (res.text || '').trim() || '(empty answer)'
    await as(name).reply(rootId, { text: text.slice(0, 9800), labels: { ...labels, model: res.model } })
    log(`${name} (${res.model}) done in ${Math.round((Date.now() - t0) / 1000)} s`)
    return text
  } catch (e) {
    log(`${name} failed: ${e.message}`)
    await as(name).reply(rootId, { text: `I could not answer: ${e.message}`, labels: { ...labels, error: 'yes' } }).catch(() => {})
    return null
  }
}

async function debate(root) {
  const id = root.id
  const cwd = cwdOf(root)
  const question = root.text.replace(/@debate\b/i, '').trim() + attachment(root)
  await team.label(id, { set: { status: 'running', round: '1' } })
  log(`debate #${id} started with ${DEBATERS.join(', ')}`)

  const r1 = {}
  await Promise.all(DEBATERS.map(async name => {
    r1[name] = await speak(name, id, `You are "${name}", one of several AI agents (${DEBATERS.join(', ')}) asked the same question independently.
Answer on your own. Check facts where you can (read files, search the web) before you answer.
Use exactly these headings:
**Position:** one or two sentences.
**Evidence:** what you checked and what it showed. Mark anything you did not verify.
**Confidence:** low, medium or high, with one reason.
${RULES.replace('{cwd}', cwd)}

Question from ${OWNER}:
${question}`, cwd, { round: '1' })
  }))

  const live = DEBATERS.filter(n => r1[n])
  if (live.length >= 2) {
    await team.label(id, { set: { round: '2' } })
    const all = live.map(n => `### ${n}\n${r1[n]}`).join('\n\n')
    await Promise.all(live.map(name => speak(name, id, `You are "${name}". Round 2 of a debate. Here are all round-1 answers, yours included:

${all}

For each main claim of the OTHER agents, give a verdict: CONFIRMED, REFUTED or UNVERIFIED, with the check you ran or the reason.
Agreement without a check counts as UNVERIFIED. Then give **Final position:** and say whether it changed and why.
${RULES.replace('{cwd}', cwd)}

Original question:
${question}`, cwd, { round: '2' })))
  }

  const convo = await transcript(id)
  let verdict, judgeModel = 'none'
  try {
    const res = await AGENTS.claude(`You are the judge of a debate between AI agents. Do not add new opinions; judge only what is in the thread.
Write a verdict card for ${OWNER_DESC}, with exactly these headings:
**Answer:** the best-supported answer in 1 to 3 sentences.
**Agreed:** bullet points, only claims that an agent actually checked.
**Disagreed:** bullet points, with who said what and which side the evidence favors.
**Needs you:** decisions only ${OWNER} can make (product, scope, money, wording). Write "None" if there are none.
Never use the em dash character.

Thread:
${convo}`, cwd)
    verdict = (res.text || '').trim()
    judgeModel = res.model
  } catch (e) {
    verdict = `The judge failed: ${e.message}`
  }
  await as('judge').reply(id, { text: verdict.slice(0, 9800), labels: { kind: 'verdict', model: judgeModel } })
  const needs = /\*\*Needs you:\*\*\s*(.*)/is.exec(verdict)?.[1]?.trim() || ''
  const status = !needs || /^none\b/i.test(needs) ? 'done' : 'needs-you'
  await team.label(id, { set: { status }, unset: ['round'] })
  log(`debate #${id} finished: ${status}`)
}

// ---------- event loop ----------

function handle(msg) {
  if (msg.deleted || BOT_PROFILES.has(msg.by?.profile)) return
  const text = msg.text || ''
  if ((msg.channel === 'debate' && !msg.re) || /@debate\b/i.test(text)) {
    return debate(msg.re ? { ...msg, id: msg.re } : msg)
  }
  const named = new Set([...text.matchAll(/@(\w+)\b/g)].map(m => m[1].toLowerCase()))
  const names = named.has('all') ? NAMES.filter(n => n !== 'grok' || named.has('grok')) : NAMES.filter(n => named.has(n))
  if (names.length) return answerMentions(msg, names)
}

async function main() {
  let after = existsSync(CURSOR_FILE) ? readFileSync(CURSOR_FILE, 'utf8').trim() : undefined
  if (!after) { // first start: begin at the head, do not replay old messages
    const head = await team.threads({ limit: 1 }).catch(() => null)
    after = head?.cursor
  }
  log(`runner up on ${BOARD_URL}, after cursor ${after ?? '(start)'}; agents: ${NAMES.join(', ')}; debaters: ${DEBATERS.join(', ')}`)
  await team.createChannel('debate').catch(() => {}) // exists already: fine
  let lastState
  const onState = s => { const k = JSON.stringify(s); if (k !== lastState) { lastState = k; log('feed:', k) } }
  for await (const ev of team.events(after ? { after } : {}, { onState })) {
    writeFileSync(CURSOR_FILE, String(ev.cursor))
    if (ev.type !== 'message.posted' || !ev.message) continue
    Promise.resolve(handle(ev.message)).catch(e => log('handler error:', e.stack || e.message))
  }
}

// Never exit on a lost connection: wait and resume from the saved cursor, so no message is missed.
for (;;) {
  try { await main() } catch (e) { log('runner error, retrying in 5 s:', e.message) }
  await new Promise(r => setTimeout(r, 5000))
}

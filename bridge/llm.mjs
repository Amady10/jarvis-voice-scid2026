/**
 * OpenAI-compatible streaming tool-calling backend for JARVIS (Groq & Gemini).
 *
 * Replaces the Claude Agent SDK session when GROQ_API_KEY or GEMINI_API_KEY
 * is configured, while speaking the exact same WebSocket turn contract to the
 * browser and enforcing the exact same policy.mjs gates.
 */

import { spawn } from 'node:child_process'
import { glob, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, resolve as resolvePath } from 'node:path'
import { z } from 'zod'
import { fetchText } from './net.mjs'
import { displayToolDefs } from './panels.mjs'
import { checkToolUse, fetchTargetProblem } from './policy.mjs'
import { uiToolDefs } from './ui.mjs'

export const PROVIDERS = {
  groq: {
    url: 'https://api.groq.com/openai/v1/chat/completions',
    defaultModel: 'openai/gpt-oss-120b',
  },
  gemini: {
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    defaultModel: 'gemini-2.5-flash',
  },
}

const MAX_TOOL_TURNS = 10
const MAX_HISTORY_MESSAGES = 28
const MAX_OUTPUT_CHARS = 12_000
const BASH_TIMEOUT_MS = 30_000

function stripJsonSchemaMeta(node) {
  if (Array.isArray(node)) return node.map(stripJsonSchemaMeta)
  if (!node || typeof node !== 'object') return node
  const out = {}
  for (const [k, v] of Object.entries(node)) {
    if (k === '$schema' || k === 'additionalProperties') continue
    out[k] = stripJsonSchemaMeta(v)
  }
  return out
}

function zodShapeToParameters(shape) {
  const raw = z.toJSONSchema(z.object(shape), { unrepresentable: 'any' })
  return stripJsonSchemaMeta(raw)
}

function expandPath(target, cwd) {
  const s = String(target ?? '').trim()
  const expanded = s.startsWith('~') ? homedir() + s.slice(1) : s
  return resolvePath(cwd, expanded)
}

function capText(text, max = MAX_OUTPUT_CHARS) {
  const s = String(text ?? '')
  return s.length <= max ? s : `${s.slice(0, max)}\n...[truncated ${s.length - max} chars]`
}

function runCommand(command, cwd, signal) {
  return new Promise((resolve) => {
    const child = spawn('bash', ['-lc', command], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const append = (chunk) => {
      if (out.length < MAX_OUTPUT_CHARS * 2) out += chunk.toString('utf8')
    }
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      finish(`Command timed out after ${BASH_TIMEOUT_MS / 1000}s.\n${capText(out)}`)
    }, BASH_TIMEOUT_MS)
    const onAbort = () => {
      child.kill('SIGTERM')
      finish('Command cancelled.')
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (err) => finish(`Error: ${err.message}`))
    child.on('exit', (code) => {
      const body = capText(out.trim())
      finish(code === 0 ? body || '(no output)' : `Exit ${code}:\n${body}`)
    })
  })
}

function runGrep(pattern, searchPath, signal) {
  return new Promise((resolve) => {
    const child = spawn('grep', ['-rnE', '--exclude-dir=node_modules', '--exclude-dir=.git', '-m', '50', pattern, searchPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let errOut = ''
    const timer = setTimeout(() => child.kill('SIGTERM'), 15_000)
    const onAbort = () => child.kill('SIGTERM')
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (d) => {
      if (out.length < MAX_OUTPUT_CHARS * 2) out += d.toString('utf8')
    })
    child.stderr.on('data', (d) => {
      if (errOut.length < 2000) errOut += d.toString('utf8')
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve(`Error: ${err.message}`)
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (code === 1 && !out) return resolve('No matches.')
      if (code !== 0 && !out) return resolve(`Error: ${errOut.trim() || `exit ${code}`}`)
      resolve(capText(out.trim()))
    })
  })
}

function buildBuiltinTools({ allowWrites, workspace }) {
  const defs = [
    {
      name: 'Read',
      policyName: 'Read',
      description: 'Read a text file from disk. Always verify path is within allowed roots.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute or workspace-relative file path.' },
          offset: { type: 'integer', description: 'Optional 1-based start line.' },
          limit: { type: 'integer', description: 'Optional max lines (default 200).' },
        },
        required: ['file_path'],
      },
      handler: async (args) => {
        const target = expandPath(args.file_path, workspace)
        const content = await readFile(target, 'utf8')
        const lines = content.split('\n')
        const start = Math.max(1, Number(args.offset) || 1) - 1
        const count = Math.min(400, Math.max(1, Number(args.limit) || 200))
        return capText(lines.slice(start, start + count).join('\n'))
      },
    },
    {
      name: 'Glob',
      policyName: 'Glob',
      description: 'Find files matching a glob pattern inside an allowed folder.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Glob pattern, e.g. "**/*.ts" or "*".' },
          path: { type: 'string', description: 'Base directory (defaults to workspace).' },
        },
        required: ['pattern'],
      },
      handler: async (args) => {
        const cwd = args.path ? expandPath(args.path, workspace) : workspace
        const hits = []
        for await (const entry of glob(String(args.pattern || '*'), {
          cwd,
          exclude: (p) => p === 'node_modules' || p === '.git',
        })) {
          hits.push(entry)
          if (hits.length >= 100) break
        }
        return hits.length ? hits.join('\n') : 'No matching files.'
      },
    },
    {
      name: 'Grep',
      policyName: 'Grep',
      description: 'Search file contents with an extended regular expression.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regex pattern to search for.' },
          path: { type: 'string', description: 'File or directory path (defaults to workspace).' },
        },
        required: ['pattern'],
      },
      handler: async (args, signal) => {
        const target = args.path ? expandPath(args.path, workspace) : workspace
        const st = await stat(target).catch(() => null)
        if (!st) return `Not found: ${target}`
        return runGrep(String(args.pattern ?? ''), target, signal)
      },
    },
    {
      name: 'WebFetch',
      policyName: 'WebFetch',
      description: 'Fetch a public web page and return its readable text.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Public http(s) URL to fetch.' },
        },
        required: ['url'],
      },
      handler: async (args) => {
        const res = await fetchText(String(args.url ?? ''), {
          maxBytes: 1_000_000,
          timeoutMs: 12_000,
        })
        const plain = res.text
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
        return capText(`URL: ${res.url}\n${plain}`)
      },
    },
  ]

  if (allowWrites) {
    defs.push(
      {
        name: 'Bash',
        policyName: 'Bash',
        description:
          'Execute a bash command on the user machine (open apps, inspect system, run scripts, manage files).',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Shell command to execute with bash -lc.' },
          },
          required: ['command'],
        },
        handler: async (args, signal) => runCommand(String(args.command ?? ''), workspace, signal),
      },
      {
        name: 'Write',
        policyName: 'Write',
        description: 'Create or overwrite a text file inside an allowed folder.',
        parameters: {
          type: 'object',
          properties: {
            file_path: { type: 'string', description: 'Target file path.' },
            content: { type: 'string', description: 'Full file content.' },
          },
          required: ['file_path', 'content'],
        },
        handler: async (args) => {
          const target = expandPath(args.file_path, workspace)
          await mkdir(dirname(target), { recursive: true })
          await writeFile(target, String(args.content ?? ''), 'utf8')
          return `Wrote ${target}`
        },
      },
      {
        name: 'Edit',
        policyName: 'Edit',
        description: 'Replace an exact substring in an existing file.',
        parameters: {
          type: 'object',
          properties: {
            file_path: { type: 'string', description: 'Target file path.' },
            old_string: { type: 'string', description: 'Exact text to replace.' },
            new_string: { type: 'string', description: 'Replacement text.' },
          },
          required: ['file_path', 'old_string', 'new_string'],
        },
        handler: async (args) => {
          const target = expandPath(args.file_path, workspace)
          const raw = await readFile(target, 'utf8')
          const oldStr = String(args.old_string ?? '')
          if (!oldStr || !raw.includes(oldStr)) {
            return 'Error: old_string not found in file.'
          }
          await writeFile(target, raw.replace(oldStr, String(args.new_string ?? '')), 'utf8')
          return `Updated ${target}`
        },
      },
    )
  }

  return defs
}

function buildToolRegistry({ allowWrites, workspace, emitBlade, emitUi, disableCamera, disableInterface }) {
  const registry = new Map()
  const add = (entry) => registry.set(entry.name, entry)

  for (const t of buildBuiltinTools({ allowWrites, workspace })) add(t)

  for (const t of displayToolDefs(emitBlade, { camera: !disableCamera })) {
    add({
      name: t.name,
      policyName: `mcp__jarvis__${t.name}`,
      description: t.description,
      parameters: zodShapeToParameters(t.schema),
      handler: async (args) => {
        const res = await t.handler(args)
        return res.content?.map((c) => c.text).join('\n') || 'Done.'
      },
    })
  }

  if (!disableInterface) {
    for (const t of uiToolDefs(emitUi)) {
      add({
        name: t.name,
        policyName: `mcp__jarvis_ui__${t.name}`,
        description: t.description,
        parameters: zodShapeToParameters(t.schema),
        handler: async (args) => {
          const res = await t.handler(args)
          return res.content?.map((c) => c.text).join('\n') || 'Done.'
        },
      })
    }
  }

  const openAiTools = [...registry.values()].map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }))

  return { registry, openAiTools }
}

/** Trim older messages while keeping system prompt and complete user/assistant turns. */
function trimHistory(history) {
  if (history.length <= MAX_HISTORY_MESSAGES + 1) return
  let cut = history.length - MAX_HISTORY_MESSAGES
  while (cut < history.length && history[cut].role !== 'user') cut++
  if (cut > 1 && cut < history.length) {
    history.splice(1, cut - 1)
  }
}

async function streamCompletion({ url, apiKey, model, messages, tools, signal, onText }) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages,
      tools,
      tool_choice: 'auto',
      stream: true,
    }),
    signal,
  })

  if (!res.ok) {
    const errBody = await res.text().catch(() => '')
    throw new Error(`LLM HTTP ${res.status}: ${errBody.slice(0, 300)}`)
  }
  if (!res.body) throw new Error('LLM returned an empty stream')

  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  const toolCalls = new Map()

  const processLine = (line) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) return
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') return
    let parsed
    try {
      parsed = JSON.parse(payload)
    } catch {
      return
    }
    const delta = parsed?.choices?.[0]?.delta
    if (!delta) return

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      content += delta.content
      onText(delta.content)
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0
        let entry = toolCalls.get(idx)
        if (!entry) {
          entry = {
            id: tc.id || `call_${idx}_${Date.now().toString(36)}`,
            type: 'function',
            function: { name: '', arguments: '' },
          }
          toolCalls.set(idx, entry)
        }
        if (tc.id) entry.id = tc.id
        if (tc.function?.name) entry.function.name += tc.function.name
        if (tc.function?.arguments) entry.function.arguments += tc.function.arguments
      }
    }
  }

  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true })
    let nl
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl)
      buffer = buffer.slice(nl + 1)
      processLine(line)
    }
  }
  if (buffer.trim()) processLine(buffer)

  return {
    content,
    toolCalls: [...toolCalls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => v),
  }
}

export function createLlmSession({
  provider,
  apiKey,
  model,
  systemPrompt,
  allowWrites,
  workspace,
  roots,
  disableCamera,
  disableInterface,
  sendTurn,
  emitBlade,
  emitUi,
  announceTool,
  onTurnEnd,
}) {
  const endpoint = PROVIDERS[provider]
  if (!endpoint) throw new Error(`Unsupported LLM provider: ${provider}`)

  const { registry, openAiTools } = buildToolRegistry({
    allowWrites,
    workspace,
    emitBlade,
    emitUi,
    disableCamera,
    disableInterface,
  })

  const history = [{ role: 'system', content: systemPrompt }]
  let activeAbort = null
  let closed = false

  async function executeTool(tc, signal) {
    const name = tc.function?.name || ''
    const def = registry.get(name)
    if (!def) return `Error: unknown tool "${name}".`

    let args = {}
    try {
      args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {}
    } catch {
      return 'Error: invalid JSON arguments.'
    }

    announceTool(tc.id, def.policyName)

    const verdict = checkToolUse(def.policyName, args, {
      allowWrites,
      cwd: workspace,
      roots,
    })
    if (!verdict.allow) return verdict.reason

    if (def.policyName === 'WebFetch') {
      const problem = await fetchTargetProblem(args?.url)
      if (problem) return `Blocked: ${problem}.`
    }

    try {
      return await def.handler(args, signal)
    } catch (err) {
      return `Error: ${err?.message ?? err}`
    }
  }

  async function runTurn(text) {
    if (closed) return
    const controller = new AbortController()
    activeAbort = controller
    history.push({ role: 'user', content: text })
    trimHistory(history)

    let finalText = ''
    try {
      for (let step = 0; step < MAX_TOOL_TURNS; step++) {
        if (controller.signal.aborted || closed) return
        const { content, toolCalls } = await streamCompletion({
          url: endpoint.url,
          apiKey,
          model,
          messages: history,
          tools: openAiTools,
          signal: controller.signal,
          onText: (delta) => sendTurn({ type: 'text', delta }),
        })
        if (controller.signal.aborted || closed) return

        if (!toolCalls.length) {
          finalText = content
          history.push({ role: 'assistant', content })
          sendTurn({ type: 'done', text: finalText, costUsd: null })
          return
        }

        history.push({
          role: 'assistant',
          content: content || null,
          tool_calls: toolCalls,
        })

        for (const tc of toolCalls) {
          if (controller.signal.aborted || closed) return
          const result = await executeTool(tc, controller.signal)
          history.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: String(result ?? ''),
          })
        }
      }

      sendTurn({
        type: 'error',
        message: 'Le tour a dépassé le nombre maximal d’étapes.',
      })
    } catch (err) {
      if (controller.signal.aborted || err?.name === 'AbortError' || closed) {
        console.log('[jarvis] turn interrupted')
        return
      }
      console.error(`[jarvis] ${provider} turn failed:`, err)
      sendTurn({
        type: 'error',
        message: `Erreur ${provider}: ${err?.message ?? 'échec de requête.'}`,
      })
    } finally {
      if (activeAbort === controller) activeAbort = null
      onTurnEnd?.()
    }
  }

  return {
    ask(text) {
      return runTurn(text)
    },
    interrupt() {
      activeAbort?.abort()
    },
    close() {
      closed = true
      activeAbort?.abort()
    },
  }
}


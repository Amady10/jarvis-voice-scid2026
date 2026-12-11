/**
 * OpenCode CLI backend for JARVIS.
 *
 * Bridges JARVIS's WebSocket turn protocol to the local `opencode` CLI
 * (`opencode run --format json`) so the voice interface can be driven by the
 * same OpenCode setup — same providers, same model — as the terminal session,
 * with no separate Claude Code login or API key.
 *
 * Each WebSocket connection keeps a persistent OpenCode session via
 * `-s <sessionID>` (captured from the JSON event stream), surfaces tool use
 * on the HUD, and supports instant barge-in by terminating the in-flight
 * `opencode run` child process. The child must always run with the same
 * cwd (the workspace) — an OpenCode session is bound to the directory it was
 * created in, and continuing it from elsewhere silently yields nothing.
 */

import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

export const DEFAULT_OPENCODE_MODEL = 'auto'
export const FALLBACK_OPENCODE_MODELS = [
  'google/gemini-flash-lite-latest',
  'google/gemini-3.5-flash-lite',
  'google/gemini-3-flash-preview',
]
const FIRST_RESPONSE_TIMEOUT_MS = 45_000

function isExecutable(filePath) {
  try {
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Locate the `opencode` binary from JARVIS_OPENCODE_BIN, PATH, or
 * ~/.opencode/bin/opencode. Desktop launchers often omit ~/.opencode/bin
 * from PATH, so check it explicitly.
 */
export function findOpencodeBinary() {
  const explicit = process.env.JARVIS_OPENCODE_BIN?.trim()
  if (explicit) return isExecutable(explicit) ? explicit : null

  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    const candidate = join(dir, 'opencode')
    if (isExecutable(candidate)) return candidate
  }

  const fallback = join(homedir(), '.opencode', 'bin', 'opencode')
  return isExecutable(fallback) ? fallback : null
}

/**
 * Create a per-connection OpenCode session matching the bridge turn contract.
 */
export function createOpencodeSession({
  opencodeBin,
  systemPrompt,
  allowWrites,
  workspace,
  model = process.env.JARVIS_OPENCODE_MODEL?.trim() || DEFAULT_OPENCODE_MODEL,
  sendTurn,
  onTurnEnd,
}) {
  let currentModel = model
  let sessionId = null
  let activeChild = null
  let activeInterrupted = false
  let closed = false
  let turnChain = Promise.resolve()

  const modelCandidates = [
    model,
    ...FALLBACK_OPENCODE_MODELS.filter((m) => m !== model),
  ]

  const buildPrompt = (text) => {
    if (sessionId) return text
    return (
      `[CONSIGNES SYSTÈME POUR CETTE SESSION VOCALE JARVIS]\n` +
      `${systemPrompt.trim()}\n` +
      `[RÈGLES OUTILS]\n` +
      `- Réponds uniquement par du texte parlé fluide en français (sans markdown, sans astérisques, sans URLs).\n` +
      `- N'utilise pas d'outils d'interface Claude inexistants; utilise tes outils standard uniquement si nécessaire pour répondre à la demande.\n` +
      `- Pour une question simple (heure, date, discussion, culture générale), réponds directement, sans aucun outil — ne lance pas de commande système pour connaître l'heure ou la date, et ne parcours aucun fichier.\n\n` +
      `[MESSAGE UTILISATEUR]\n${text}`
    )
  }

  function runTurn(text, attemptIndex = modelCandidates.indexOf(currentModel)) {
    if (closed) return Promise.resolve()
    const idx = attemptIndex >= 0 ? attemptIndex : 0
    const activeModel = modelCandidates[idx] ?? currentModel

    return new Promise((resolve) => {
      const prompt = buildPrompt(text)
      const startedAt = Date.now()
      const stamp = () =>
        `[jarvis ${new Date().toTimeString().slice(0, 8)}]`
      console.log(
        `${stamp()} opencode turn start (${activeModel}, ${sessionId ? `session ${sessionId}` : 'new session'}, ${prompt.length} chars)`,
      )
      const args = ['run', '--format', 'json']
      if (activeModel && activeModel !== 'auto') args.push('-m', activeModel)
      if (allowWrites) args.push('--auto')
      if (sessionId) args.push('-s', sessionId)
      args.push(prompt)

      const child = spawn(opencodeBin, args, {
        cwd: workspace,
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      activeChild = child
      activeInterrupted = false

      let stdoutBuf = ''
      let stderrBuf = ''
      let streamedText = ''
      let turnError = ''
      let finishedTurn = false
      let timedOut = false
      let receivedContent = false
      const announcedTools = new Set()
      const emittedByPart = new Map()

      const responseTimer = setTimeout(() => {
        if (receivedContent || finishedTurn || activeInterrupted || closed) return
        timedOut = true
        console.warn(
          `${stamp()} opencode model ${activeModel} timed out after ${FIRST_RESPONSE_TIMEOUT_MS / 1000}s without response`,
        )
        try {
          child.kill('SIGTERM')
        } catch {
          /* already exited */
        }
        setTimeout(() => {
          if (activeChild === child) {
            try {
              child.kill('SIGKILL')
            } catch {
              /* already exited */
            }
          }
        }, 1000).unref?.()
      }, FIRST_RESPONSE_TIMEOUT_MS)
      responseTimer.unref?.()

      const clearTimers = () => {
        clearTimeout(responseTimer)
      }

      const settle = () => {
        clearTimers()
        if (activeChild === child) activeChild = null
        onTurnEnd?.()
        resolve()
      }

      const tryFallback = (reason) => {
        const nextIdx = idx + 1
        if (
          activeInterrupted ||
          closed ||
          streamedText.trim() ||
          nextIdx >= modelCandidates.length
        ) {
          return false
        }
        const nextModel = modelCandidates[nextIdx]
        currentModel = nextModel
        console.warn(
          `${stamp()} opencode switching model: ${activeModel} -> ${nextModel} (${reason})`,
        )
        clearTimers()
        if (activeChild === child) activeChild = null
        runTurn(text, nextIdx).then(resolve)
        return true
      }

      const fail = (message) => {
        finishedTurn = true
        console.error('[jarvis] opencode turn failed:', message)
        sendTurn({ type: 'error', message })
      }

      const handleLine = (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let ev
        try {
          ev = JSON.parse(trimmed)
        } catch {
          return
        }

        if (ev.sessionID && !sessionId) sessionId = ev.sessionID

        // First frame back from the CLI: the turn is alive. Surface it as a
        // tool announcement so the face switches to its working state (and
        // speaks a filler) immediately, instead of sitting silent for the
        // seconds OpenCode needs to spawn and generate — silence that reads
        // as a crash and provokes the user into repeating themselves.
        if (ev.type === 'step_start' && !announcedTools.has('__started')) {
          announcedTools.add('__started')
          if (!activeInterrupted && !closed) {
            sendTurn({ type: 'tool', name: 'opencode' })
          }
        }

        if (ev.type === 'text' && typeof ev.part?.text === 'string') {
          receivedContent = true
          clearTimers()
          const partId = ev.part.id ?? '__part'
          const already = emittedByPart.get(partId) ?? 0
          const delta = ev.part.text.slice(already)
          if (delta) {
            emittedByPart.set(partId, ev.part.text.length)
            streamedText += delta
            if (!activeInterrupted && !closed) {
              sendTurn({ type: 'text', delta })
            }
          }
          return
        }

        if (ev.type === 'tool_use') {
          receivedContent = true
          clearTimers()
          const key = ev.part?.id ?? `${ev.part?.tool ?? 'tool'}-${announcedTools.size}`
          if (!announcedTools.has(key)) {
            announcedTools.add(key)
            console.log(`${stamp()} opencode tool: ${ev.part?.tool || 'tool'}`)
            if (!activeInterrupted && !closed) {
              sendTurn({ type: 'tool', name: ev.part?.tool || 'tool' })
            }
          }
          return
        }

        if (ev.type === 'error') {
          turnError =
            ev.error?.data?.message ||
            ev.error?.message ||
            'OpenCode a échoué pendant le tour.'
        }
      }

      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8')
        let nl
        while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nl)
          stdoutBuf = stdoutBuf.slice(nl + 1)
          handleLine(line)
        }
      })

      child.stderr.on('data', (chunk) => {
        if (stderrBuf.length < 4000) stderrBuf += chunk.toString('utf8')
      })

      child.on('error', (err) => {
        if (!finishedTurn && !activeInterrupted && !closed) {
          fail(`Impossible de lancer OpenCode : ${err.message}`)
        }
        settle()
      })

      child.on('exit', (code) => {
        if (stdoutBuf.trim()) handleLine(stdoutBuf)
        if (!finishedTurn) {
          const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
          if (activeInterrupted || closed) {
            console.log(`${stamp()} turn interrupted after ${elapsed}s`)
          } else if (timedOut) {
            if (tryFallback('timeout')) return
            fail(`OpenCode (${activeModel}) n'a pas répondu à temps.`)
          } else if (turnError) {
            if (tryFallback(turnError.slice(0, 120))) return
            fail(turnError.slice(0, 300))
          } else if (code === 0) {
            finishedTurn = true
            console.log(
              `${stamp()} opencode turn done in ${elapsed}s (${streamedText.trim().length} chars)`,
            )
            sendTurn({
              type: 'done',
              text: streamedText.trim(),
              costUsd: null,
            })
          } else {
            const detail = stderrBuf.trim().split('\n').pop() || `code ${code}`
            if (tryFallback(detail)) return
            fail(`OpenCode s’est arrêté de façon inattendue (${detail}).`)
          }
        }
        settle()
      })
    })
  }

  return {
    ask(text) {
      const next = turnChain.then(() => runTurn(text))
      turnChain = next.catch(() => {})
      return next
    },
    interrupt() {
      if (!activeChild) return
      activeInterrupted = true
      const target = activeChild
      try {
        target.kill('SIGTERM')
      } catch {
        return
      }
      setTimeout(() => {
        if (activeChild === target) {
          try {
            target.kill('SIGKILL')
          } catch {
            /* already exited */
          }
        }
      }, 1000).unref?.()
    },
    close() {
      closed = true
      if (activeChild) {
        activeInterrupted = true
        try {
          activeChild.kill('SIGTERM')
        } catch {
          /* already exited */
        }
      }
    },
  }
}

import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { agentPipePath, type PipeResponse } from './pipe'

/**
 * Côté serveur MCP : envoie une commande à l'application GTrace ouverte (une
 * connexion par commande, simple et sans état) et attend sa réponse.
 */
export function callGTrace(method: string, params?: unknown, timeoutMs = 16 * 60_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = connect(agentPipePath())
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      fn()
    }
    const timer = setTimeout(
      () => finish(() => reject(new Error(`GTrace n'a pas répondu à « ${method} » à temps.`))),
      timeoutMs
    )
    socket.on('error', (e: NodeJS.ErrnoException) =>
      finish(() =>
        reject(
          e.code === 'ENOENT' || e.code === 'ECONNREFUSED'
            ? new Error("GTrace n'est pas ouvert : lancez l'application, puis réessayez.")
            : e
        )
      )
    )
    socket.on('connect', () => socket.write(JSON.stringify({ id: 1, method, params }) + '\n'))
    const lines = createInterface({ input: socket })
    // readline réémet les erreurs du socket : sans écouteur, une application
    // fermée (tube absent) ferait tomber tout le serveur MCP. Déjà traitées plus haut.
    lines.on('error', () => undefined)
    lines.once('line', (line) => {
      finish(() => {
        try {
          const res = JSON.parse(line) as PipeResponse
          if (res.ok) resolve(res.result)
          else reject(new Error(res.error ?? 'Erreur dans GTrace'))
        } catch (e) {
          reject(e instanceof Error ? e : new Error(String(e)))
        }
      })
    })
  })
}

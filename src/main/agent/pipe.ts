import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'

/**
 * Adresse du canal local entre le serveur MCP et l'application ouverte : un
 * tube nommé sous Windows (inaccessible depuis le réseau), une socket Unix
 * ailleurs. Une par utilisateur de la machine.
 */
export function agentPipePath(): string {
  const user = (userInfo().username || 'user').replace(/[^\w.-]/g, '_')
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\gtrace-agent-${user}`
    : join(tmpdir(), `gtrace-agent-${user}.sock`)
}

/** Message du canal : une ligne JSON par requête et par réponse. */
export interface PipeRequest {
  id: number
  method: string
  params?: unknown
}

export interface PipeResponse {
  id: number
  ok: boolean
  result?: unknown
  error?: string
}

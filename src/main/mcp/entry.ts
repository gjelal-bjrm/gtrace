/**
 * Point d'entrée Node pur du serveur MCP, compilé à part (out/main/mcp.js).
 *
 * « GTrace.exe --mcp » relance l'exécutable avec ELECTRON_RUN_AS_NODE et ce
 * fichier : en mode application, Electron ne lit pas son entrée standard sous
 * Windows, et l'assistant IA ne recevrait jamais de réponse. Rien ici ne doit
 * dépendre d'Electron.
 */
import { createMcpServer } from './server'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const sessionsDir = arg('--sessions-dir')
const sidecarExe = arg('--sidecar')
if (!sessionsDir || !sidecarExe) {
  console.error('[gtrace-mcp] usage : mcp.js --sessions-dir <dossier> --sidecar <exe> [--version <x>]')
  process.exit(2)
}

void createMcpServer({ sessionsDir, sidecarExe, version: arg('--version') ?? '0.0.0' }).start()

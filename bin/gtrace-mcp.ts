/**
 * GTrace — serveur MCP en développement (depuis le code source).
 * L'application installée fournit le même serveur : `GTrace.exe --mcp`.
 *
 *   npx tsx bin/gtrace-mcp.ts [--sessions-dir <dir>]
 *
 * ⚠ stdout est le transport MCP : tout diagnostic passe par stderr.
 */
import { join } from 'node:path'
import { createMcpServer } from '../src/main/mcp/server'

function resolveSessionsDir(): string {
  const argIndex = process.argv.indexOf('--sessions-dir')
  if (argIndex >= 0 && process.argv[argIndex + 1]) return process.argv[argIndex + 1]
  if (process.env.GTRACE_SESSIONS_DIR) return process.env.GTRACE_SESSIONS_DIR
  const appData =
    process.env.APPDATA ??
    (process.platform === 'darwin'
      ? join(process.env.HOME ?? '', 'Library', 'Application Support')
      : join(process.env.HOME ?? '', '.config'))
  return join(appData, 'gtrace', 'sessions')
}

void createMcpServer({
  sessionsDir: resolveSessionsDir(),
  sidecarExe: process.env.GTRACE_SIDECAR ?? join(__dirname, '..', 'resources', 'sidecar', 'GTrace.Parser.exe'),
  version: (require('../package.json') as { version: string }).version
}).start()

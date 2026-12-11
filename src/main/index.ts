import { app, BrowserWindow, shell } from 'electron'
import { join } from 'node:path'
import { SidecarService } from './services/SidecarService'
import { DebugService } from './services/DebugService'
import { DebugSessionManager } from './services/DebugSessionManager'
import { XEventsProfiler } from './services/XEventsService'
import { ConnectionStore } from './services/ConnectionStore'
import { HistoryStore } from './services/HistoryStore'
import { McpConnectionStore } from './services/McpConnectionStore'
import { McpAudit } from './mcp/audit'
import { AiDiagnosisService } from './ai/AiDiagnosisService'
import { WorkspaceStore } from './services/WorkspaceStore'
import { closeAllPools } from './services/SqlService'
import { initAutoUpdate, registerUpdateHandlers } from './services/UpdateService'
import { registerIpcHandlers } from './ipc/handlers'
import { connectionFromArgv } from './cli'
import { AgentBridge } from './agent/AgentBridge'
import { spawn } from 'node:child_process'

let sidecar: SidecarService | null = null
let sessions: DebugSessionManager | null = null
let profiler: XEventsProfiler | null = null
let mainWindow: BrowserWindow | null = null
let agentBridge: AgentBridge | null = null

function sidecarExePath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'sidecar', 'GTrace.Parser.exe')
    : join(app.getAppPath(), 'resources', 'sidecar', 'GTrace.Parser.exe')
}

function createWindow(connectionId?: string | null): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#16181d',
    // .ico multi-tailles : la barre de titre et la barre des tâches prennent
    // la version dessinée pour les petites tailles, pas une réduction floue.
    icon: app.isPackaged
      ? join(process.resourcesPath, 'icon.ico')
      : join(app.getAppPath(), 'build', 'icon.ico'),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  mainWindow = win
  win.on('ready-to-show', () => win.show())
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })

  // Lancé avec « --connection <id|nom> » : le renderer s'y connecte une fois
  // l'espace de travail restauré (il ne le remplace pas, il s'y ajoute).
  if (connectionId) {
    win.webContents.once('did-finish-load', () =>
      win.webContents.send('connection:open', connectionId)
    )
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// « GTrace.exe --mcp » : serveur MCP pour un assistant IA (Claude Code…),
// sans fenêtre, qui parle sur stdin/stdout. Lancé par l'assistant, il coexiste
// avec l'application ouverte (pas de verrou d'instance) et la pilote par le
// canal local d'AgentBridge.
if (process.argv.includes('--mcp')) {
  startMcpMode()
} else if (!app.requestSingleInstanceLock()) {
  // Verrou d'instance unique : un seul processus GTrace, sinon deux instances
  // écrivent le même workspace.json et se marchent dessus. Une seconde commande
  // (« GTrace.exe --connection <id> » lancé par GRay) est redirigée vers la
  // fenêtre existante au lieu d'ouvrir une seconde application.
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    const win = mainWindow
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.focus()
    const id = connectionFromArgv(argv, app.isPackaged)
    if (id) win.webContents.send('connection:open', id)
  })

  bootstrap()
}

/**
 * Serveur MCP : relance l'exécutable en Node pur sur out/main/mcp.js, avec la
 * même entrée et la même sortie. (En mode application, Electron ne lit pas
 * stdin sous Windows.) Ce processus attend simplement que l'autre se termine.
 */
function startMcpMode(): void {
  const child = spawn(
    process.execPath,
    [
      join(__dirname, 'mcp.js'),
      '--sessions-dir',
      join(app.getPath('userData'), 'sessions'),
      '--sidecar',
      sidecarExePath(),
      '--version',
      app.getVersion()
    ],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', windowsHide: true }
  )
  child.on('exit', (code) => app.exit(code ?? 0))
  child.on('error', (e) => {
    console.error(`[gtrace-mcp] démarrage impossible : ${e.message}`)
    app.exit(1)
  })
}

function bootstrap(): void {
  void app.whenReady().then(() => {
    sidecar = new SidecarService(sidecarExePath())
    sessions = new DebugSessionManager(sidecar)
    profiler = new XEventsProfiler(sidecar)
    const userData = app.getPath('userData')
    const connections = new ConnectionStore()
    const history = new HistoryStore(join(userData, 'sessions'))
    const mcpConnections = new McpConnectionStore(userData, sidecar)
    const mcpAudit = new McpAudit(userData)
    registerIpcHandlers(
      sidecar,
      new DebugService(sidecar),
      sessions,
      profiler,
      connections,
      history,
      mcpConnections,
      mcpAudit,
      new AiDiagnosisService(userData, sidecar),
      new WorkspaceStore(userData)
    )
    registerUpdateHandlers()
    agentBridge = new AgentBridge(() => mainWindow, history, mcpConnections, connections, mcpAudit)
    agentBridge.start()
    createWindow(connectionFromArgv(process.argv, app.isPackaged))
    // Vérifie au lancement puis toutes les 6 h (inactif en dev).
    initAutoUpdate()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('will-quit', () => {
  agentBridge?.stop()
  sidecar?.dispose()
  void sessions?.disposeAll()
  profiler?.disposeAll()
  void closeAllPools()
})

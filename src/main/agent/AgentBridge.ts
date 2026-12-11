import { app, ipcMain, type BrowserWindow } from 'electron'
import { createServer, type Server, type Socket } from 'node:net'
import { existsSync, rmSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type {
  AgentCommand,
  AgentMethod,
  AgentOpenParams,
  AgentReply,
  AgentRunOutcome,
  AgentTabInfo,
  AgentUiState,
  AgentViewParams
} from '@shared/agent'
import type { HistoryStore } from '../services/HistoryStore'
import type { McpConnectionStore } from '../services/McpConnectionStore'
import type { ConnectionStore } from '../services/ConnectionStore'
import type { McpAudit } from '../mcp/audit'
import { agentPipePath, type PipeRequest, type PipeResponse } from './pipe'

const UI_TIMEOUT_MS = 30_000
/** Une procédure longue peut tourner plusieurs minutes. */
const RUN_TIMEOUT_MS = 15 * 60_000

export type AgentRunParams = Omit<AgentOpenParams, 'sql' | 'title'> & { sql?: string; title?: string }

/**
 * Écoute, dans l'application ouverte, les commandes du serveur MCP (processus
 * lancé par l'assistant IA) et les relaie à la fenêtre. Toutes les
 * autorisations se décident ici, pas dans la fenêtre ni dans le serveur MCP :
 * connexion ouverte à l'IA dans « Accès de l'IA », « runs autonomes » pour
 * exécuter, jamais une connexion marquée production.
 */
export class AgentBridge {
  private server: Server | null = null
  private nextId = 1
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()

  constructor(
    private readonly getWindow: () => BrowserWindow | null,
    private readonly history: HistoryStore,
    private readonly grants: McpConnectionStore,
    private readonly connections: ConnectionStore,
    private readonly audit: McpAudit
  ) {
    ipcMain.on('agent:reply', (_event, reply: AgentReply) => {
      const p = this.pending.get(reply.id)
      if (!p) return
      this.pending.delete(reply.id)
      clearTimeout(p.timer)
      if (reply.ok) p.resolve(reply.result)
      else p.reject(new Error(reply.error ?? 'Erreur inconnue dans la fenêtre GTrace'))
    })
  }

  start(): void {
    const path = agentPipePath()
    // Socket Unix laissée par un arrêt brutal (un tube nommé Windows disparaît seul).
    if (process.platform !== 'win32' && existsSync(path)) rmSync(path)
    this.server = createServer((socket) => this.serve(socket))
    this.server.on('error', (e) => console.error(`[agent] canal indisponible : ${e.message}`))
    this.server.listen(path)
  }

  stop(): void {
    this.server?.close()
    this.server = null
  }

  private serve(socket: Socket): void {
    const lines = createInterface({ input: socket })
    // readline réémet les erreurs du socket (client coupé net) : sans écouteur,
    // c'est toute l'application qui tomberait.
    lines.on('error', () => undefined)
    lines.on('line', (line) => {
      let req: PipeRequest
      try {
        req = JSON.parse(line) as PipeRequest
      } catch {
        return
      }
      void this.handle(req.method, req.params)
        .then((result): PipeResponse => ({ id: req.id, ok: true, result }))
        .catch((e): PipeResponse => ({ id: req.id, ok: false, error: e instanceof Error ? e.message : String(e) }))
        .then((res) => {
          if (!socket.destroyed) socket.write(JSON.stringify(res) + '\n')
        })
    })
    socket.on('error', () => undefined)
  }

  private async handle(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'ping':
        return { app: 'GTrace', version: app.getVersion() }
      case 'state':
        return this.state()
      case 'readTab':
        return this.readTab((params as { tabId: string }).tabId)
      case 'open':
        return this.open(params as AgentOpenParams)
      case 'run':
        return this.run(params as AgentRunParams)
      case 'view':
        return this.view(params as AgentViewParams)
      case 'historyChanged':
        // Une exécution « en coulisses » vient d'être enregistrée : la liste se rafraîchit.
        void this.callUi('historyChanged').catch(() => undefined)
        return { notified: true }
      default:
        throw new Error(`Commande inconnue : ${method}`)
    }
  }

  private async state(): Promise<AgentUiState & { authorized: unknown[] }> {
    const ui = (await this.callUi('state')) as AgentUiState
    const authorized = this.grants.list().map((g) => ({
      connectionId: g.id,
      label: g.label,
      server: g.server,
      database: g.database,
      canRun: g.allowUnattendedRuns === true
    }))
    return { ...ui, authorized }
  }

  /** SQL d'un onglet : seulement s'il n'est lié à aucune connexion, ou à une connexion autorisée. */
  private async readTab(tabId: string): Promise<unknown> {
    const tab = (await this.callUi('readTab', { tabId })) as AgentTabInfo & { content: string }
    if (tab.connectionSavedId && !this.grants.list().some((g) => g.id === tab.connectionSavedId)) {
      throw new Error(
        "Cet onglet est lié à une connexion que vous n'avez pas ouverte à l'IA (GTrace › Outils › Accès IA / MCP)."
      )
    }
    return tab
  }

  private async open(params: AgentOpenParams): Promise<{ tabId: string }> {
    this.gate(params.connectionId, false)
    try {
      const res = (await this.callUi('open', params)) as { tabId: string }
      this.log('open_in_gtrace', params.connectionId, params.title, 0, true)
      return res
    } catch (e) {
      this.log('open_in_gtrace', params.connectionId, params.title, -1, false, e)
      throw e
    }
  }

  private async run(params: AgentRunParams): Promise<AgentRunOutcome> {
    this.gate(params.connectionId, true)
    const label = params.title ?? params.tabId ?? '(onglet)'
    try {
      let tabId = params.tabId ?? null
      if (params.sql !== undefined) {
        tabId = ((await this.callUi('open', { ...params, title: params.title ?? 'Requête de Claude' })) as { tabId: string })
          .tabId
      }
      if (!tabId) throw new Error('Fournir sql (nouvel onglet) ou tabId (onglet existant).')
      const outcome = (await this.callUi(
        'run',
        { tabId, connectionId: params.connectionId },
        RUN_TIMEOUT_MS
      )) as AgentRunOutcome
      this.log('run_in_gtrace', params.connectionId, label, outcome.stepCount, outcome.errors.length === 0, outcome.errors[0])
      return outcome
    } catch (e) {
      this.log('run_in_gtrace', params.connectionId, label, -1, false, e)
      throw e
    }
  }

  /** Enregistre le Déroulé préparé avec l'exécution, puis l'applique dans la fenêtre. */
  private async view(params: AgentViewParams): Promise<{ applied: boolean }> {
    const entry = this.history.load(params.historyId)
    if (params.view) this.history.setView(params.historyId, { ...entry.view, ...params.view })
    if (params.bookmarks) {
      const merged: Record<number, string> = { ...(entry.bookmarks ?? {}) }
      for (const [k, name] of Object.entries(params.bookmarks)) {
        if (name.trim()) merged[Number(k)] = name
        else delete merged[Number(k)]
      }
      this.history.setBookmarks(params.historyId, merged)
    }
    return (await this.callUi('applyView', params)) as { applied: boolean }
  }

  /**
   * Autorisation d'une connexion pour l'IA : ouverte dans « Accès de l'IA »,
   * avec « runs autonomes » pour exécuter, jamais en production, et présente
   * dans les connexions enregistrées de GTrace (c'est elle que la fenêtre ouvre).
   */
  private gate(connectionId: string, toRun: boolean): void {
    const grant = this.grants.list().find((g) => g.id === connectionId)
    if (!grant) {
      throw new Error(
        `Connexion « ${connectionId} » non ouverte à l'IA. Dans GTrace : connectez-vous à la base, puis Outils › Accès IA / MCP › « Autoriser cette connexion ».`
      )
    }
    if (toRun && !grant.allowUnattendedRuns) {
      throw new Error(
        `La connexion « ${grant.label} » n'autorise pas l'IA à exécuter : dans GTrace, Outils › Accès IA / MCP, cochez « Lancer des sessions de débogage » puis autorisez-la de nouveau.`
      )
    }
    if (!this.connections.list().some((c) => c.id === connectionId)) {
      throw new Error(
        `La connexion « ${grant.label} » n'est plus enregistrée dans GTrace : reconnectez-vous-y puis autorisez-la de nouveau.`
      )
    }
    if (this.connections.isProduction(connectionId)) {
      throw new Error(`Refus : « ${grant.label} » est marquée production, l'IA n'y exécute rien.`)
    }
  }

  private log(tool: string, connectionId: string, label: string, rows: number, ok: boolean, err?: unknown): void {
    const message = err === undefined ? undefined : err instanceof Error ? err.message : String(err)
    this.audit.log({ tool, connectionId, sql: label, rows, ok, ...(message ? { message } : {}) })
  }

  /** Envoie une commande à la fenêtre et attend sa réponse. */
  private callUi(method: AgentMethod, params?: unknown, timeoutMs = UI_TIMEOUT_MS): Promise<unknown> {
    const win = this.getWindow()
    if (!win || win.isDestroyed() || win.webContents.isLoading()) {
      return Promise.reject(new Error('La fenêtre GTrace est fermée ou en cours de chargement.'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`La fenêtre GTrace n'a pas répondu à « ${method} » à temps.`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      const command: AgentCommand = { id, method, params }
      win.webContents.send('agent:command', command)
    })
  }
}

import type {
  AgentCommand,
  AgentOpenParams,
  AgentRunOutcome,
  AgentTabInfo,
  AgentUiState,
  AgentViewParams
} from '@shared/agent'
import { useEditorStore, type EditorTab } from '../stores/editorStore'
import { useConnectionsStore, type OpenConnection } from '../stores/connectionsStore'
import { useReplayStore } from '../stores/replayStore'

/**
 * Exécution, dans la fenêtre, des commandes d'un assistant IA relayées par
 * AgentBridge (les autorisations y ont déjà été vérifiées). Tout ce que fait
 * l'assistant passe par les mêmes onglets, la même exécution et le même
 * Déroulé que l'utilisateur : il voit tout, et peut reprendre la main.
 */
export interface AgentContext {
  /** Exécution ou session de débogage en cours */
  locked: boolean
  /** Rend l'onglet actif, l'exécute et attend la fin (historique enregistré). */
  runTab: (tabId: string) => Promise<AgentRunOutcome>
  /** Ouvre une exécution de l'historique (onglet + Déroulé). */
  showHistory: (historyId: string) => Promise<void>
  /** La liste « Exécutions passées » doit se relire. */
  bumpHistory: () => void
  /** L'onglet actif a changé : l'analyse et le replay affichés ne valent plus. */
  resetDerived: () => void
}

const BUSY =
  "GTrace est occupé (exécution ou débogage en cours dans la fenêtre) : réessayez quand elle sera terminée."

export async function handleAgentCommand(cmd: AgentCommand, ctx: AgentContext): Promise<unknown> {
  switch (cmd.method) {
    case 'state':
      return uiState(ctx)
    case 'readTab': {
      const { tabId } = cmd.params as { tabId: string }
      const tab = findTab(tabId)
      return { ...tabInfo(tab), content: tab.content }
    }
    case 'open':
      if (ctx.locked) throw new Error(BUSY)
      return openTab(cmd.params as AgentOpenParams, ctx)
    case 'run': {
      if (ctx.locked) throw new Error(BUSY)
      const { tabId, connectionId } = cmd.params as { tabId: string; connectionId: string }
      const tab = findTab(tabId)
      if (savedIdOf(tab) !== connectionId) {
        throw new Error("Cet onglet n'est pas lié à la connexion indiquée : rouvrez-le avec open_in_gtrace.")
      }
      if (tab.breakpoints.length > 0) {
        throw new Error(
          "Cet onglet porte des points d'arrêt : l'exécution s'y mettrait en pause. Demandez à l'utilisateur de les retirer, ou ouvrez un nouvel onglet."
        )
      }
      return ctx.runTab(tabId)
    }
    case 'applyView':
      return applyView(cmd.params as AgentViewParams, ctx)
    case 'historyChanged':
      ctx.bumpHistory()
      return { ok: true }
  }
}

function findTab(tabId: string): EditorTab {
  const tab = useEditorStore.getState().tabs.find((t) => t.id === tabId)
  if (!tab) throw new Error(`Onglet introuvable : ${tabId} (fermé ?)`)
  return tab
}

function savedIdOf(tab: EditorTab): string | null {
  const conn = useConnectionsStore.getState().connections.find((c) => c.id === tab.connectionId)
  return conn && 'id' in conn.ref ? conn.ref.id : null
}

function tabInfo(tab: EditorTab): AgentTabInfo {
  return {
    tabId: tab.id,
    title: tab.title,
    connectionSavedId: savedIdOf(tab),
    database: tab.database,
    active: tab.id === useEditorStore.getState().activeId,
    dirty: tab.dirty,
    trialRun: tab.trialRun
  }
}

function uiState(ctx: AgentContext): AgentUiState {
  const replay = useReplayStore.getState()
  const editor = useEditorStore.getState()
  return {
    tabs: editor.tabs.map(tabInfo),
    busy: ctx.locked,
    displayed: replay.run
      ? {
          historyId: replay.historyId,
          title: editor.active().title,
          step: replay.currentStep,
          stepCount: replay.run.steps.length
        }
      : null
  }
}

/** Connexion enregistrée ouverte dans la fenêtre (ouverte au besoin, comme « --connection »). */
async function ensureConnection(savedId: string): Promise<OpenConnection> {
  const open = useConnectionsStore
    .getState()
    .connections.filter((c) => 'id' in c.ref && c.ref.id === savedId)
  const plain = open.find((c) => !c.ref.database) ?? open[0]
  if (plain) return plain
  const saved = (await window.gtrace.listConnections()).find((c) => c.id === savedId)
  if (!saved) throw new Error('Connexion enregistrée introuvable dans GTrace.')
  const test = await window.gtrace.testConnection({ id: savedId })
  if (!test.ok) throw new Error(`Connexion impossible à « ${saved.name} » : ${test.error ?? 'erreur inconnue'}`)
  const conn: OpenConnection = {
    id: crypto.randomUUID(),
    ref: { id: savedId },
    label: saved.name,
    server: saved.server,
    user: saved.user,
    version: test.serverVersion?.split('\n')[0]?.trim() ?? 'SQL Server',
    production: saved.production ?? false,
    color: saved.color ?? null,
    defaultDatabase: saved.database || 'master'
  }
  useConnectionsStore.getState().add(conn)
  return conn
}

async function openTab(p: AgentOpenParams, ctx: AgentContext): Promise<{ tabId: string }> {
  const conn = await ensureConnection(p.connectionId)
  // La base par défaut reste « null » : l'onglet suit alors la connexion.
  const database = p.database && p.database !== conn.defaultDatabase ? p.database : null
  const params: Record<string, string | null> = {}
  for (const [name, value] of Object.entries(p.params ?? {})) {
    params[name.startsWith('@') ? name : `@${name}`] = value
  }
  const editor = useEditorStore.getState()
  if (p.tabId && editor.tabs.some((t) => t.id === p.tabId)) {
    editor.setActive(p.tabId)
    editor.patchActive({ title: p.title, content: p.sql })
  } else {
    editor.openVirtual(p.title, p.sql, database, conn.id)
  }
  useEditorStore.getState().patchActive({
    connectionId: conn.id,
    database,
    paramValues: params,
    snapshotTargets: (p.trackTables ?? []).join(', '),
    trialRun: p.trialRun
  })
  ctx.resetDerived()
  return { tabId: useEditorStore.getState().activeId }
}

async function applyView(p: AgentViewParams, ctx: AgentContext): Promise<{ applied: boolean }> {
  const replay = useReplayStore.getState()
  if (replay.historyId === p.historyId && replay.run) {
    if (p.view) replay.applyView(p.view)
    if (p.bookmarks) {
      // Déjà enregistrés dans l'historique par AgentBridge : affichage seulement.
      const bookmarks = { ...replay.bookmarks }
      for (const [k, name] of Object.entries(p.bookmarks)) {
        if (name.trim()) bookmarks[Number(k)] = name
        else delete bookmarks[Number(k)]
      }
      useReplayStore.setState({ bookmarks })
    }
    return { applied: true }
  }
  if (!p.show) return { applied: false }
  if (ctx.locked) throw new Error(BUSY)
  // L'entrée relue porte déjà le Déroulé préparé et les signets.
  await ctx.showHistory(p.historyId)
  return { applied: true }
}

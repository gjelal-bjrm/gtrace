import type { RunView } from './types'

/**
 * Pilotage de la fenêtre GTrace par un assistant IA (Claude Code…).
 *
 * Le serveur MCP est un processus à part, lancé par l'assistant. Il parle à
 * l'application ouverte par un tube nommé local (AgentBridge, côté main), qui
 * relaie à la fenêtre les commandes ci-dessous : ouvrir un onglet, l'exécuter
 * sous les yeux de l'utilisateur, préparer un Déroulé. Les autorisations
 * (connexion ouverte à l'IA, « runs autonomes », jamais la production) sont
 * vérifiées côté main avant tout relais.
 */

/** Ouvre (ou remplace) un onglet prêt à exécuter. */
export interface AgentOpenParams {
  /** Connexion enregistrée dans GTrace (même id que son autorisation IA) */
  connectionId: string
  database?: string | null
  title: string
  sql: string
  /** Valeurs des paramètres, ex. { '@Id': '5' } (null = NULL) */
  params?: Record<string, string | null>
  /** Tables à suivre (snapshots) : #temp, @var, dbo.Table */
  trackTables?: string[]
  /** Exécution d'essai : écritures annulées à la fin */
  trialRun: boolean
  /** Onglet à réutiliser (son contenu est remplacé) ; sinon un nouvel onglet */
  tabId?: string | null
}

/** Résultat d'une exécution lancée dans la fenêtre. */
export interface AgentRunOutcome {
  tabId: string
  /** Entrée d'historique (null : rien d'exécuté, ex. erreur de syntaxe) */
  historyId: string | null
  stepCount: number
  resultsets: number
  /** Erreurs SQL et échecs avant exécution, en clair */
  errors: string[]
  rollback: 'complete' | 'partial' | null
}

export interface AgentTabInfo {
  tabId: string
  title: string
  /** Connexion enregistrée liée à l'onglet (null : aucune) */
  connectionSavedId: string | null
  database: string | null
  active: boolean
  dirty: boolean
  trialRun: boolean
}

export interface AgentUiState {
  tabs: AgentTabInfo[]
  /** Exécution ou session de débogage en cours : ouvrir / exécuter attendront */
  busy: boolean
  /** Exécution affichée dans le Déroulé */
  displayed: { historyId: string | null; title: string; step: number; stepCount: number } | null
}

/** Prépare le Déroulé d'une exécution enregistrée (et l'affiche si `show`). */
export interface AgentViewParams {
  historyId: string
  view?: RunView
  /** Signets à poser (nom vide = retirer) */
  bookmarks?: Record<number, string>
  show: boolean
}

export type AgentMethod = 'state' | 'readTab' | 'open' | 'run' | 'applyView' | 'historyChanged'

/** Commande main → fenêtre, et sa réponse. */
export interface AgentCommand {
  id: number
  method: AgentMethod
  params?: unknown
}

export interface AgentReply {
  id: number
  ok: boolean
  result?: unknown
  error?: string
}

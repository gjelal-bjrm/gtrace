/**
 * GTrace — serveur MCP pour les assistants IA (Claude Code…), par stdio.
 *
 * Deux familles d'outils :
 * - lecture des exécutions enregistrées (historique) et inspection lecture
 *   seule des bases autorisées : fonctionnent sans l'application ;
 * - pilotage de la fenêtre GTrace ouverte (ouvrir un onglet, l'exécuter sous
 *   les yeux de l'utilisateur, préparer un Déroulé) : passent par le canal
 *   local de l'application (AgentBridge), qui vérifie les autorisations.
 *
 * Lancé par `GTrace.exe --mcp` (application installée) ou
 * `npx tsx bin/gtrace-mcp.ts` (développement).
 * ⚠ stdout est le transport MCP : tout diagnostic passe par stderr.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { AgentRunOutcome, AgentUiState } from '@shared/agent'
import type { HistoryEntry } from '@shared/types'
import { HistoryStore } from '../services/HistoryStore'
import { SidecarService } from '../services/SidecarService'
import { McpConnectionStore } from '../services/McpConnectionStore'
import { closeAllPools } from '../services/SqlService'
import { buildMarkdown } from '../services/ExportService'
import { callGTrace } from '../agent/AgentClient'
import { McpAudit } from './audit'
import { McpGateway } from './McpGateway'
import {
  executionPath,
  findVariableChanges,
  procSource,
  sessionSummary,
  stepsPage,
  variablesAtStep
} from './summarizers'

export interface McpServerOptions {
  /** Dossier des exécutions enregistrées (userData/sessions) */
  sessionsDir: string
  /** Exécutable du moteur d'analyse ScriptDom */
  sidecarExe: string
  version: string
}

const INSTRUCTIONS = `GTrace est un débogueur T-SQL pour SQL Server : il exécute un script ou le corps d'une procédure en enregistrant chaque instruction (lignes, variables, tables suivies), puis l'utilisateur rejoue l'exécution dans le « Déroulé ».

Pour travailler AVEC l'utilisateur, utilisez la fenêtre GTrace (il voit le résultat) :
1. gtrace_status : connexions autorisées (connectionId) et onglets ouverts.
2. list_procedures / get_procedure : trouver et lire une procédure (code + paramètres).
3. run_in_gtrace : exécuter une procédure, sa version modifiée ou un script, avec les paramètres, dans un onglet GTrace. L'utilisateur voit le Déroulé ; vous recevez un sessionId.
4. Outils de lecture (get_session_summary, find_variable_changes, get_steps…) sur ce sessionId pour comprendre.
5. prepare_timeline : nommer les moments clés, suivre une variable, épingler deux étapes à comparer, écrire une note : le Déroulé s'ouvre ainsi préparé.

Règles :
- GTrace ne remplace JAMAIS une procédure en base (pas d'ALTER/CREATE PROCEDURE déployé) : pour tester une modification, passez la version modifiée complète dans sql — elle est exécutée sans être enregistrée sur le serveur. Le déploiement reste à l'utilisateur.
- Par défaut, vos exécutions sont des exécutions d'essai : tout est annulé à la fin (ROLLBACK), la trace reste. Ne passez keepChanges: true que si l'utilisateur demande explicitement de garder les modifications.
- Numéros d'étape : à partir de 0 (l'interface affiche « Étape 1 » pour l'étape 0).
- run_debug_session exécute sans fenêtre (rien ne s'affiche) : préférez run_in_gtrace quand l'utilisateur veut voir.`

function jsonResult(value: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 1) }] }
}

function errorResult(e: unknown): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  return { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true }
}

/** Enveloppe un outil : toute erreur devient un résultat lisible par l'assistant. */
function safe<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A) => {
    try {
      return jsonResult(await fn(args))
    } catch (e) {
      return errorResult(e)
    }
  }
}

const paramsSchema = z
  .record(z.string().nullable())
  .optional()
  .describe('valeurs des paramètres, ex. {"@Id": "5", "@Date": "2026-01-31"} (null = NULL)')
const trackSchema = z
  .array(z.string())
  .optional()
  .describe('tables à suivre : leur contenu est capturé après chaque écriture (#temp, @var, dbo.Table)')

export function createMcpServer(opts: McpServerOptions): { start: () => Promise<void> } {
  if (!existsSync(opts.sessionsDir)) mkdirSync(opts.sessionsDir, { recursive: true })
  const store = new HistoryStore(opts.sessionsDir)
  // Le canal d'inspection partage le dossier userData avec l'app :
  // mcp-connections.json (opt-in) + mcp-audit.jsonl y vivent.
  const userDataDir = dirname(opts.sessionsDir)
  const sidecar = new SidecarService(opts.sidecarExe)
  const mcpConnections = new McpConnectionStore(userDataDir, sidecar)
  const audit = new McpAudit(userDataDir)
  const gateway = new McpGateway(sidecar, mcpConnections, audit, opts.sessionsDir)

  /** Résout un id de session ('latest' accepté) en entrée complète. */
  function loadSession(sessionId: string): HistoryEntry {
    if (sessionId === 'latest') {
      const first = store.list()[0]
      if (!first) throw new Error('Aucune session enregistrée.')
      return store.load(first.id)
    }
    return store.load(sessionId)
  }

  /** Source à exécuter : SQL fourni, ou corps d'une procédure lu en base. */
  async function sourceFor(a: {
    connectionId: string
    database?: string
    proc?: string
    sql?: string
    title?: string
  }): Promise<{ sql: string; title: string }> {
    if (a.sql !== undefined) return { sql: a.sql, title: a.title ?? 'Requête de Claude' }
    if (a.proc) {
      const p = await gateway.getProcedure(a.connectionId, a.proc, a.database)
      return { sql: p.definition, title: a.title ?? p.name }
    }
    throw new Error('Fournir sql (script ou version modifiée) ou proc (procédure en base).')
  }

  const server = new McpServer({ name: 'gtrace', version: opts.version }, { instructions: INSTRUCTIONS })

  // ─── Pilotage de la fenêtre GTrace ──────────────────────────────────────────

  server.tool(
    'gtrace_status',
    "État de la fenêtre GTrace : connexions ouvertes à l'IA (connectionId, canRun = droit d'exécuter), onglets ouverts, exécution affichée. Point de départ pour travailler avec l'utilisateur.",
    {},
    safe(async () => {
      try {
        const state = (await callGTrace('state', undefined, 30_000)) as AgentUiState & { authorized: unknown[] }
        return { gtraceOpen: true, ...state }
      } catch (e) {
        return {
          gtraceOpen: false,
          reason: e instanceof Error ? e.message : String(e),
          authorized: gateway.listConnections(),
          hint: "Sans la fenêtre, seuls la lecture de l'historique et les outils lecture seule fonctionnent."
        }
      }
    })
  )

  server.tool(
    'list_procedures',
    "Procédures stockées d'une base (nom qualifié, date de modification), filtrables par une partie du nom.",
    {
      connectionId: z.string().describe('connexion autorisée (gtrace_status ou list_readonly_connections)'),
      database: z.string().optional().describe('base (défaut : celle de la connexion)'),
      search: z.string().optional().describe('partie du nom, ex. « Facture »')
    },
    safe(({ connectionId, database, search }) => gateway.listProcedures(connectionId, database, search))
  )

  server.tool(
    'get_procedure',
    "Code source complet (CREATE PROCEDURE…) et paramètres (nom, type, OUTPUT, valeur par défaut — null si aucune) d'une procédure stockée.",
    {
      connectionId: z.string(),
      name: z.string().describe('ex. dbo.CalculFacture'),
      database: z.string().optional()
    },
    safe(({ connectionId, name, database }) => gateway.getProcedure(connectionId, name, database))
  )

  server.tool(
    'read_tab',
    "SQL d'un onglet ouvert dans GTrace (tabId donné par gtrace_status) : ce que l'utilisateur est en train d'écrire ou de lire.",
    { tabId: z.string() },
    safe(({ tabId }) => callGTrace('readTab', { tabId }, 30_000))
  )

  server.tool(
    'open_in_gtrace',
    "Ouvre dans GTrace un onglet prêt à exécuter (script, procédure en base, ou version modifiée), avec les paramètres et les tables suivies déjà remplis — sans l'exécuter. Pour une proposition que l'utilisateur relira et lancera lui-même (F5).",
    {
      connectionId: z.string(),
      database: z.string().optional(),
      proc: z.string().optional().describe('procédure en base à ouvrir telle quelle'),
      sql: z.string().optional().describe('ou SQL à ouvrir (version modifiée complète d’une procédure, script…)'),
      title: z.string().optional().describe("titre de l'onglet"),
      params: paramsSchema,
      trackTables: trackSchema,
      keepChanges: z.boolean().optional().describe("false (défaut) : l'onglet est réglé en exécution d'essai"),
      tabId: z.string().optional().describe("onglet existant à remplacer plutôt qu'en ouvrir un nouveau")
    },
    safe(async (a) => {
      const src = await sourceFor(a)
      return callGTrace(
        'open',
        {
          connectionId: a.connectionId,
          database: a.database ?? null,
          title: src.title,
          sql: src.sql,
          params: a.params,
          trackTables: a.trackTables,
          trialRun: a.keepChanges !== true,
          tabId: a.tabId ?? null
        },
        60_000
      )
    })
  )

  server.tool(
    'run_in_gtrace',
    "Exécute dans la fenêtre GTrace, sous les yeux de l'utilisateur, une procédure en base, sa version modifiée ou un script, avec ses paramètres. L'exécution est enregistrée : le sessionId renvoyé sert aux outils de lecture et à prepare_timeline. Par défaut, exécution d'essai (tout est annulé à la fin).",
    {
      connectionId: z.string(),
      database: z.string().optional(),
      proc: z.string().optional().describe('procédure en base, exécutée telle quelle'),
      sql: z.string().optional().describe('ou SQL : version modifiée complète d’une procédure, ou script'),
      tabId: z.string().optional().describe('ou onglet déjà ouvert à exécuter tel quel (sans proc ni sql)'),
      title: z.string().optional(),
      params: paramsSchema,
      trackTables: trackSchema,
      keepChanges: z
        .boolean()
        .optional()
        .describe("true seulement si l'utilisateur demande de garder les écritures en base")
    },
    safe(async (a) => {
      const reuseTab = a.tabId !== undefined && a.proc === undefined && a.sql === undefined
      const src = reuseTab ? null : await sourceFor(a)
      const outcome = (await callGTrace('run', {
        connectionId: a.connectionId,
        database: a.database ?? null,
        tabId: a.tabId ?? null,
        ...(src ? { title: src.title, sql: src.sql } : {}),
        params: a.params,
        trackTables: a.trackTables,
        trialRun: a.keepChanges !== true
      })) as AgentRunOutcome
      if (!outcome.historyId) {
        return { tabId: outcome.tabId, status: 'non exécuté', errors: outcome.errors }
      }
      return {
        sessionId: outcome.historyId,
        tabId: outcome.tabId,
        status: outcome.errors.length > 0 ? 'erreur' : 'ok',
        errors: outcome.errors,
        changes:
          outcome.rollback === 'complete'
            ? 'annulées (exécution d’essai)'
            : outcome.rollback === 'partial'
              ? 'partiellement annulées : le script a fermé la transaction lui-même'
              : 'conservées en base',
        summary: sessionSummary(store.load(outcome.historyId)),
        hint: 'prepare_timeline(sessionId) pour guider l’utilisateur dans le Déroulé'
      }
    })
  )

  server.tool(
    'prepare_timeline',
    "Prépare le Déroulé d'une exécution enregistrée et l'affiche dans GTrace : signets nommés sur les étapes clés, filtre, variable suivie, comparaison de deux moments, étape affichée et une note d'explication. Enregistré avec l'exécution : l'utilisateur le retrouve en la rouvrant. Étapes numérotées à partir de 0.",
    {
      sessionId: z.string().describe("id de session ou 'latest'"),
      bookmarks: z
        .array(z.object({ step: z.number().int().min(0), name: z.string().describe('nom vide = retirer') }))
        .optional()
        .describe('moments clés à nommer'),
      filter: z
        .enum(['all', 'calc', 'read', 'write', 'call', 'ctrl', 'error', 'slow', 'marks'])
        .optional()
        .describe("étapes montrées : familles d'instructions, lentes ou signets"),
      followVariable: z.string().nullable().optional().describe('variable à suivre, ex. @Total (null = aucune)'),
      compareFrom: z
        .number()
        .int()
        .min(0)
        .nullable()
        .optional()
        .describe("étape A de « Comparer deux moments » (B = l'étape affichée)"),
      step: z.number().int().min(0).optional().describe('étape affichée'),
      note: z.string().nullable().optional().describe("explication affichée en tête du Déroulé (ce qu'il faut regarder)"),
      show: z.boolean().optional().describe('ouvrir cette exécution dans la fenêtre (défaut true)')
    },
    safe(async (a) => {
      const entry = loadSession(a.sessionId)
      const n = entry.run.steps.length
      const outOfRange = [a.step, a.compareFrom ?? undefined, ...(a.bookmarks ?? []).map((b) => b.step)].filter(
        (i) => i !== undefined && i >= n
      )
      if (outOfRange.length > 0) throw new Error(`Étape(s) ${outOfRange.join(', ')} hors limites : l'exécution compte ${n} étapes (0 à ${n - 1}).`)
      // Variable suivie : nom exact tel qu'enregistré (la casse peut différer).
      let followVar = a.followVariable
      if (followVar) {
        const known = [...new Set(entry.run.steps.flatMap((s) => Object.keys(s.variables)))]
        const wanted = followVar.startsWith('@') ? followVar : `@${followVar}`
        followVar = known.find((v) => v.toLowerCase() === wanted.toLowerCase())
        if (!followVar) {
          throw new Error(`Variable « ${wanted} » jamais écrite dans cette exécution. Variables disponibles : ${known.join(', ') || 'aucune'}.`)
        }
      }
      const view = {
        ...(a.filter !== undefined ? { filter: a.filter } : {}),
        ...(followVar !== undefined ? { followVar } : {}),
        ...(a.compareFrom !== undefined ? { compareFrom: a.compareFrom } : {}),
        ...(a.step !== undefined ? { step: a.step } : {}),
        ...(a.note !== undefined ? { note: a.note } : {})
      }
      const bookmarks = a.bookmarks ? Object.fromEntries(a.bookmarks.map((b) => [b.step, b.name])) : undefined
      try {
        const res = await callGTrace(
          'view',
          { historyId: entry.id, view, bookmarks, show: a.show !== false },
          60_000
        )
        return { sessionId: entry.id, ...(res as object) }
      } catch (e) {
        // Application fermée : le Déroulé préparé est quand même enregistré.
        if (Object.keys(view).length > 0) store.setView(entry.id, { ...entry.view, ...view })
        if (bookmarks) {
          const merged: Record<number, string> = { ...(entry.bookmarks ?? {}) }
          for (const [k, v] of Object.entries(bookmarks)) {
            if (v.trim()) merged[Number(k)] = v
            else delete merged[Number(k)]
          }
          store.setBookmarks(entry.id, merged)
        }
        return {
          sessionId: entry.id,
          applied: false,
          saved: true,
          reason: e instanceof Error ? e.message : String(e)
        }
      }
    })
  )

  // ─── Lecture des exécutions enregistrées ────────────────────────────────────

  server.tool(
    'list_sessions',
    'Liste les sessions de debug GTrace enregistrées (les plus récentes en premier).',
    {
      limit: z.number().int().min(1).max(50).optional().describe('Nombre max (défaut 20)'),
      status: z.enum(['ok', 'erreur']).optional().describe('Filtrer par statut'),
      procName: z.string().optional().describe('Filtrer par nom de procédure (contient)')
    },
    async ({ limit, status, procName }) => {
      const sessions = store
        .list()
        .filter((s) => {
          if (status === 'ok' && s.errorCount > 0) return false
          if (status === 'erreur' && s.errorCount === 0) return false
          if (procName && !s.title.toLowerCase().includes(procName.toLowerCase())) return false
          return true
        })
        .slice(0, limit ?? 20)
        .map((s) => ({
          sessionId: s.id,
          title: s.title,
          savedAt: s.savedAt,
          server: s.server,
          database: s.database,
          stepCount: s.stepCount,
          status: s.errorCount > 0 ? 'erreur' : 'ok',
          errorCount: s.errorCount
        }))
      return jsonResult({ sessions, hint: "utilisez get_session_summary(sessionId) pour démarrer un diagnostic ('latest' accepté)" })
    }
  )

  server.tool(
    'get_session_summary',
    "Résumé compact d'une session : paramètres, erreurs (lignes du source), chemin d'exécution agrégé, statements les plus lents, variables les plus modifiées. Point d'entrée du diagnostic.",
    { sessionId: z.string().describe("Id de session ou 'latest'") },
    safe(async ({ sessionId }) => sessionSummary(loadSession(sessionId)))
  )

  server.tool(
    'get_proc_source',
    "Source T-SQL original de la session, avec numéros de ligne (tel qu'exécuté, versionné par hash). Les lignes des steps/erreurs se réfèrent à ce source.",
    { sessionId: z.string() },
    safe(async ({ sessionId }) => procSource(loadSession(sessionId)))
  )

  server.tool(
    'get_steps',
    'Steps de la timeline, paginés (jamais la trace entière). Filtres par plage de steps ou par lignes du source.',
    {
      sessionId: z.string(),
      fromStep: z.number().int().min(0).optional(),
      toStep: z.number().int().min(0).optional(),
      onlyLines: z.array(z.number().int().min(1)).optional().describe('Ne renvoyer que les steps de ces lignes'),
      pageSize: z.number().int().min(1).max(500).optional().describe('Défaut 100')
    },
    safe(async ({ sessionId, ...options }) => stepsPage(loadSession(sessionId), options))
  )

  server.tool(
    'get_variables_at_step',
    'État complet des variables au step donné (reconstruit en repliant les écritures des steps 0..N).',
    {
      sessionId: z.string(),
      stepIndex: z.number().int().min(0),
      names: z.array(z.string()).optional().describe('Limiter à ces variables')
    },
    safe(async ({ sessionId, stepIndex, names }) => ({
      stepIndex,
      variables: variablesAtStep(loadSession(sessionId), stepIndex, names)
    }))
  )

  server.tool(
    'find_variable_changes',
    'Tous les steps où une variable a changé de valeur, avec ancienne/nouvelle valeur — évite de paginer toute la trace.',
    { sessionId: z.string(), variableName: z.string().describe('ex. @Total') },
    safe(async ({ sessionId, variableName }) => {
      const changes = findVariableChanges(loadSession(sessionId), variableName)
      return { variableName, changeCount: changes.length, changes }
    })
  )

  server.tool(
    'get_execution_path',
    "Chemin d'exécution compact : segments séquentiels, boucles agrégées avec compteurs d'itérations, entrées en CATCH.",
    { sessionId: z.string() },
    safe(async ({ sessionId }) => ({
      segments: executionPath(loadSession(sessionId)),
      hint: 'kind=loop : iterations passages ; kind=catch : gestion d erreur empruntée'
    }))
  )

  server.tool(
    'get_resultsets',
    'Resultsets métier produits par la session (tronqués à 50 lignes), optionnellement filtrés par step producteur.',
    { sessionId: z.string(), stepIndex: z.number().int().min(0).optional() },
    safe(async ({ sessionId, stepIndex }) => {
      const entry = loadSession(sessionId)
      const sets = entry.run.resultsets
        .filter((rs) => stepIndex === undefined || rs.stepIndex === stepIndex)
        .map((rs) => ({
          index: rs.index,
          stepIndex: rs.stepIndex,
          columns: rs.columns,
          rowCount: rs.totalRows ?? rs.rows.length,
          rows: rs.rows.slice(0, 50),
          truncated: (rs.totalRows ?? rs.rows.length) > 50
        }))
      return { resultsets: sets }
    })
  )

  server.tool(
    'diff_table_snapshots',
    'Diff structuré entre deux snapshots de table de la session (lignes ajoutées/supprimées).',
    {
      sessionId: z.string(),
      snapshotA: z.number().int().min(0).describe('index du snapshot avant'),
      snapshotB: z.number().int().min(0).describe('index du snapshot après')
    },
    safe(async ({ sessionId, snapshotA, snapshotB }) => {
      const entry = loadSession(sessionId)
      const a = entry.run.snapshots[snapshotA]
      const b = entry.run.snapshots[snapshotB]
      if (!a || !b) {
        const available = entry.run.snapshots.map((s) => ({
          index: s.index,
          table: s.table,
          stepIndex: s.stepIndex,
          rowCount: s.rows.length
        }))
        return { error: 'snapshot introuvable', available }
      }
      const key = (row: unknown[]): string => JSON.stringify(row)
      const counts = new Map<string, number>()
      for (const row of a.rows) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1)
      const added: unknown[][] = []
      for (const row of b.rows) {
        const k = key(row)
        const left = counts.get(k) ?? 0
        if (left > 0) counts.set(k, left - 1)
        else added.push(row)
      }
      const removed: unknown[][] = []
      for (const row of a.rows) {
        const k = key(row)
        const left = counts.get(k) ?? 0
        if (left > 0) {
          removed.push(row)
          counts.set(k, left - 1)
        }
      }
      return {
        table: b.table,
        columns: b.columns,
        fromStep: a.stepIndex,
        toStep: b.stepIndex,
        added: added.slice(0, 50),
        removed: removed.slice(0, 50),
        truncated: added.length > 50 || removed.length > 50
      }
    })
  )

  // ─── Inspection lecture seule (milestone 6.2) ───────────────────────────────

  server.tool(
    'list_readonly_connections',
    'Liste les connexions SQL autorisées (opt-in) pour les requêtes lecture seule via MCP.',
    {},
    async () => jsonResult({ connections: gateway.listConnections() })
  )

  server.tool(
    'run_readonly_query',
    "Exécute un SELECT en lecture seule sur une connexion autorisée. Rejette tout ce qui n'est pas un SELECT pur (validation ScriptDom). Résultats plafonnés et colonnes sensibles masquées.",
    {
      connectionId: z.string().describe('id d une connexion listée par list_readonly_connections'),
      sql: z.string().describe('requête SELECT'),
      maxRows: z.number().int().min(1).max(1000).optional().describe('Défaut 200, max 1000')
    },
    safe(({ connectionId, sql, maxRows }) => gateway.runReadonlyQuery(connectionId, sql, maxRows))
  )

  server.tool(
    'get_schema_info',
    "Colonnes (types, nullabilité, identity) et index d'une table/vue sur une connexion autorisée.",
    {
      connectionId: z.string(),
      objectName: z.string().describe('ex. dbo.Client')
    },
    safe(({ connectionId, objectName }) => gateway.getSchemaInfo(connectionId, objectName))
  )

  server.tool(
    'run_debug_session',
    "Exécute SANS fenêtre (rien ne s'affiche chez l'utilisateur) une session instrumentée : procédure en base ou script, sur une connexion autorisant les runs autonomes. Pour une boucle de diagnostic rapide ; préférez run_in_gtrace quand l'utilisateur veut voir. Par défaut, exécution d'essai (tout est annulé à la fin).",
    {
      connectionId: z.string().describe('connexion avec flag « runs autonomes »'),
      proc: z.string().optional().describe('procédure en base, ex. dbo.CalculPaiement'),
      sql: z.string().optional().describe('ou script T-SQL direct'),
      params: paramsSchema,
      snapshots: z.array(z.string()).optional().describe('tables à snapshotter (#temp, @var, dbo.T)'),
      readOnly: z.boolean().optional().describe('refuser toute écriture hors #temp/@var'),
      compatLevel: z.number().int().optional(),
      keepChanges: z
        .boolean()
        .optional()
        .describe("true seulement si l'utilisateur demande de garder les écritures en base")
    },
    safe(async ({ connectionId, proc, sql: sqlText, params, snapshots, readOnly, compatLevel, keepChanges }) => {
      const res = await gateway.runDebugSession(connectionId, {
        proc,
        sql: sqlText,
        paramValues: params,
        snapshots,
        readOnly,
        compatLevel,
        rollback: keepChanges !== true
      })
      // La liste « Exécutions passées » de la fenêtre se rafraîchit, si elle est ouverte.
      void callGTrace('historyChanged', undefined, 5_000).catch(() => undefined)
      return res
    })
  )

  server.resource(
    'session-report',
    'gtrace://sessions/latest/report',
    { description: 'Rapport Markdown compact de la dernière session', mimeType: 'text/markdown' },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'text/markdown', text: buildMarkdown(loadSession('latest')) }]
    })
  )

  server.prompt(
    'diagnose_session',
    'Diagnostic méthodique d une session de debug GTrace',
    { sessionId: z.string().describe("Id de session ou 'latest'") },
    ({ sessionId }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Diagnostique la session de debug GTrace « ${sessionId} » avec la méthode suivante :
1. get_session_summary : identifie le statut, les erreurs (avec leurs lignes) et les paramètres d'entrée.
2. get_proc_source : lis le source aux lignes concernées (les numéros de ligne des steps/erreurs s'y réfèrent directement).
3. get_execution_path : vérifie quel chemin a réellement été emprunté (branches, itérations, CATCH).
4. find_variable_changes sur les variables suspectes (celles des lignes en erreur, les plus modifiées, les OUTPUT).
5. get_variables_at_step au step fautif pour l'état exact au moment de l'erreur.
6. Si des snapshots existent : diff_table_snapshots pour l'évolution des données.
7. prepare_timeline : signets sur l'étape fautive et ses causes, note qui résume le diagnostic, pour que l'utilisateur le voie dans le Déroulé.
Conclus avec : la cause racine (ligne précise), la chaîne causale (valeurs → chemin → erreur), et un correctif proposé en T-SQL (testable avec run_in_gtrace, sans déploiement). Ne suppose rien qui contredise la trace.`
          }
        }
      ]
    })
  )

  return {
    start: async () => {
      await server.connect(new StdioServerTransport())
      console.error(`[gtrace-mcp] démarré — sessions : ${opts.sessionsDir}`)
      const shutdown = (): void => {
        sidecar.dispose()
        void closeAllPools().finally(() => process.exit(0))
      }
      process.on('SIGTERM', shutdown)
      // L'assistant ferme stdin en s'arrêtant : on s'arrête avec lui.
      process.stdin.on('end', shutdown)
    }
  }
}

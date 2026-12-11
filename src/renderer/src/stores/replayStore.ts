import { create } from 'zustand'
import type { DebugRunResult, InstrumentResult, RunView, TraceStep } from '@shared/types'

/** Signets : numéro d'étape → nom donné par l'utilisateur. */
export type Bookmarks = Record<number, string>

interface RunContext {
  /** SQL exécuté (mêmes numéros de ligne que l'éditeur) : extraits du Déroulé */
  source?: string
  bookmarks?: Bookmarks
  /** Entrée d'historique où cette exécution est enregistrée */
  historyId?: string | null
  /** Déroulé préparé à rétablir */
  view?: RunView
}

interface ReplayState {
  run: DebugRunResult | null
  currentStep: number
  /** Session interactive en cours : les steps arrivent en live */
  live: boolean
  source: string
  bookmarks: Bookmarks
  historyId: string | null
  /** « Comparer deux moments » : étape épinglée (point A), comparée à l'étape courante */
  compareFrom: number | null
  /** Filtre du Déroulé : 'all', une famille, 'slow' ou 'marks' */
  filter: string
  /** Variable suivie dans le Déroulé */
  followVar: string | null
  /** Explication d'un Déroulé préparé (null = aucune) */
  note: string | null
  setFilter: (filter: string) => void
  setFollowVar: (name: string | null) => void
  setNote: (note: string | null) => void
  /** Applique un Déroulé préparé (les champs absents restent inchangés). */
  applyView: (view: RunView) => void
  setRun: (run: DebugRunResult | null, context?: RunContext) => void
  beginLive: (sessionId: string, instrument: InstrumentResult, source?: string) => void
  appendStep: (step: TraceStep) => void
  endLive: (result: DebugRunResult) => void
  /** Nomme une étape (nom vide = retire le signet) ; enregistré dans l'historique. */
  setBookmark: (stepIndex: number, name: string) => void
  /** L'exécution vient d'être enregistrée : ses signets la suivent désormais. */
  attachHistory: (historyId: string) => void
  setCompareFrom: (stepIndex: number | null) => void
  select: (index: number) => void
  next: () => void
  prev: () => void
  first: () => void
  last: () => void
}

function persistBookmarks(historyId: string | null, bookmarks: Bookmarks): void {
  if (historyId) void window.gtrace.historySetBookmarks(historyId, bookmarks).catch(() => undefined)
}

export const useReplayStore = create<ReplayState>((set, get) => ({
  run: null,
  currentStep: 0,
  live: false,
  source: '',
  bookmarks: {},
  historyId: null,
  compareFrom: null,
  filter: 'all',
  followVar: null,
  note: null,
  setRun: (run, context) => {
    set({
      run,
      currentStep: 0,
      live: false,
      compareFrom: null,
      filter: 'all',
      followVar: null,
      note: null,
      source: context?.source ?? '',
      bookmarks: context?.bookmarks ?? {},
      historyId: context?.historyId ?? null
    })
    if (context?.view) get().applyView(context.view)
  },
  setFilter: (filter) => set({ filter }),
  setFollowVar: (followVar) => set({ followVar }),
  setNote: (note) => set({ note }),
  applyView: (view) => {
    const n = get().run?.steps.length ?? 0
    const inRange = (i: number | null | undefined): boolean =>
      typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < n
    set((s) => ({
      filter: view.filter ?? s.filter,
      followVar: view.followVar !== undefined ? view.followVar : s.followVar,
      compareFrom:
        view.compareFrom === null ? null : inRange(view.compareFrom) ? view.compareFrom! : s.compareFrom,
      currentStep: inRange(view.step) ? view.step! : s.currentStep,
      note: view.note !== undefined ? view.note : s.note
    }))
  },
  beginLive: (sessionId, instrument, source) =>
    set({
      live: true,
      currentStep: 0,
      compareFrom: null,
      filter: 'all',
      followVar: null,
      note: null,
      source: source ?? '',
      bookmarks: {},
      historyId: null,
      run: {
        sessionId,
        instrument,
        steps: [],
        resultsets: [],
        outputValues: {},
        errors: [],
        snapshots: []
      }
    }),
  appendStep: (step) =>
    set((state) => {
      if (!state.run || !state.live) return state
      const steps = [...state.run.steps, step]
      return { run: { ...state.run, steps }, currentStep: steps.length - 1 }
    }),
  endLive: (result) => set((state) => ({ run: result, live: false, currentStep: state.currentStep })),
  setBookmark: (stepIndex, name) => {
    const bookmarks = { ...get().bookmarks }
    const clean = name.trim()
    if (clean) bookmarks[stepIndex] = clean
    else delete bookmarks[stepIndex]
    set({ bookmarks })
    persistBookmarks(get().historyId, bookmarks)
  },
  setCompareFrom: (stepIndex) => set({ compareFrom: stepIndex }),
  attachHistory: (historyId) => {
    set({ historyId })
    // Signets posés avant l'enregistrement (session en pause, ou pendant la sauvegarde).
    if (Object.keys(get().bookmarks).length > 0) persistBookmarks(historyId, get().bookmarks)
  },
  select: (index) => {
    const { run } = get()
    if (run && index >= 0 && index < run.steps.length) set({ currentStep: index })
  },
  next: () => get().select(get().currentStep + 1),
  prev: () => get().select(get().currentStep - 1),
  first: () => get().select(0),
  last: () => {
    const { run } = get()
    if (run && run.steps.length > 0) set({ currentStep: run.steps.length - 1 })
  }
}))

export interface VariableView {
  name: string
  value: unknown
  /** Step où la valeur courante a été écrite */
  changedAtStep: number
  /** Valeur avant la dernière écriture */
  previous: unknown
  hasPrevious: boolean
  /** La variable vient d'être écrite par le step courant */
  changedNow: boolean
}

/** État des variables au step donné, reconstruit en repliant les écritures des steps 0..index. */
export function variablesAt(run: DebugRunResult, stepIndex: number): VariableView[] {
  const map = new Map<string, VariableView>()
  for (let i = 0; i <= stepIndex && i < run.steps.length; i++) {
    for (const [name, value] of Object.entries(run.steps[i].variables)) {
      const existing = map.get(name)
      map.set(name, {
        name,
        value,
        changedAtStep: i,
        previous: existing?.value,
        hasPrevious: existing !== undefined,
        changedNow: i === stepIndex
      })
    }
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export function formatSqlValue(v: unknown): string {
  if (v === null || v === undefined) return 'NULL'
  if (v instanceof Date) return v.toISOString().replace('T', ' ').replace('Z', '')
  if (typeof v === 'string') return `'${v}'`
  return String(v)
}

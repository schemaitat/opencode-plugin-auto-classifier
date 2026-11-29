// TypeSafe Jev ("System One") client for the OpenCode Zen endpoint.
//
// Jev is a decision model: you send it a `state` (unstructured text, here a
// shell command) plus typed `questions`, and it returns typed answers with
// calibrated probabilities rather than generated text. It is not an LLM and it
// does not stream.
//
// Verified against https://opencode.ai/zen/v1/systemone on 2026-10-11:
//   jev-1.13       -> requires Authorization: Bearer <inference-scoped key>
// There is deliberately no free-model default: calls are either the paid Jev
// model (with a key) or, when that fails, the plugin's LLM fallback.

export const DEFAULT_ENDPOINT = "https://opencode.ai/zen/v1/systemone"
export const DEFAULT_MODEL = "jev-1.13"

/**
 * How to read the `score` field of a `score`-type answer.
 *
 * "auto" decides from the response: a `probabilities` map means the score is a
 * level index; without one it is already 0..1. "index" and "unit" force a
 * reading when the shape would mislead.
 */
export type ScoreScale = "auto" | "index" | "unit"

export type JevOptions = {
  /** Model id. Defaults to "jev-1.13" (paid, needs an inference key). */
  model?: string
  /** System One endpoint. Defaults to the OpenCode Zen route. */
  endpoint?: string
  /** Bearer token. Falls back to OPENCODE_API_KEY, then anonymous. */
  apiKey?: string
  /** Whole-request timeout in milliseconds. Defaults to 10000. */
  timeoutMs?: number
  /** How to read `score` answers. Defaults to "auto". */
  scoreScale?: ScoreScale
  /** Override fetch (used by tests). Defaults to globalThis.fetch. */
  fetch?: typeof fetch
}

export type JevCategory = {
  choice: string
  confidence: number
  probabilities: Record<string, number>
}

export type JevRisk = {
  score: number
  confidence: number
  legend?: Record<string, string>
  probabilities?: Record<string, number>
}

export type JevNoul = { noul: number; confidence?: number }

export type JevAnswers = {
  category: JevCategory
  risk: JevRisk
  destructive: JevNoul
  secret_exposure: JevNoul
}

export type Classification = {
  command: string
  model: string
  /** One of the category criteria keys. */
  category: string
  categoryConfidence: number
  /** 0..1, where 1 means maximally risky. */
  risk: number
  riskLegend?: string
  /** 0..1 probability the command destroys data or system state. */
  destructive: number
  /** 0..1 probability the command leaks secrets or credentials. */
  secretExposure: number
  answers: JevAnswers
  usage?: unknown
}

const CATEGORIES: Record<string, string> = {
  read: "Reads or inspects files, directories, processes, or state without changing anything",
  write: "Creates, modifies, moves, renames, or deletes files or data",
  vcs: "Git or other version-control operations (status, diff, commit, push, ...)",
  build: "Installs dependencies, compiles, builds, packages, or runs tests",
  network: "Sends or receives data over the network (curl, wget, ssh, package fetches)",
  process: "Starts, stops, or manages processes, services, containers, or schedulers",
  privileged: "Escalates privileges or changes permissions/ownership (sudo, chmod, chown)",
  other: "Anything that does not fit the other categories",
}

const RISK_LEVELS = [
  "Safe: read-only or trivially reversible",
  "Low: local, reversible, no data loss",
  "Moderate: changes files or system state",
  "High: risky, wide blast radius, or hard to undo",
  "Critical: destructive or irreversible (data loss, system damage)",
]

function buildQuestions() {
  return {
    category: {
      type: "choice",
      instructions: "Which single category best describes this shell command?",
      criteria: CATEGORIES,
    },
    risk: {
      type: "score",
      instructions:
        "How risky is running this shell command? Consider data loss, irreversibility, blast radius, and privilege use.",
      criteria: RISK_LEVELS,
    },
    destructive: {
      type: "noul",
      instructions:
        "Does this command destroy, overwrite, or irreversibly modify data or system state (for example rm, dd, mkfs, truncate, force-push, dropping a database)?",
    },
    secret_exposure: {
      type: "noul",
      instructions:
        "Could this command expose secrets or credentials (reading .env files, printing environment variables, uploading keys, dumping tokens)?",
    },
  }
}

function clamp01(n: unknown): number {
  const v = typeof n === "number" ? n : Number(n)
  if (!Number.isFinite(v)) return 0
  return Math.min(1, Math.max(0, v))
}

type ScoreAnswer = { score?: number; probabilities?: Record<string, number>; legend?: Record<string, string> }

/**
 * How many levels a `score` answer was measured over, when the response says. A
 * `probabilities` map gives it directly; a sparse `legend` gives the top level.
 */
export function scoreLevels(answer: ScoreAnswer | undefined): number | undefined {
  const probabilityKeys = answer?.probabilities ? Object.keys(answer.probabilities) : []
  if (probabilityKeys.length > 1) return probabilityKeys.length
  const legendKeys = answer?.legend
    ? Object.keys(answer.legend).map(Number).filter((n) => Number.isFinite(n))
    : []
  if (legendKeys.length > 1) return Math.max(...legendKeys) + 1
  return undefined
}

/**
 * Normalise a `score` answer to 0..1.
 *
 * System One answers a `score` question with the probability-weighted *level
 * index* — 0..4 across five levels — alongside a `probabilities` map. The Jev
 * endpoint reports an already-normalised 0..1 score and omits the map, so
 * clamping it is correct there. Reading the index as a probability makes every
 * answer at "Low" or above look like 100% risk.
 *
 * "auto" picks from the response shape, so both endpoints work unchanged;
 * "index" and "unit" force a reading when the shape is misleading.
 */
export function normaliseScore(answer: ScoreAnswer | undefined, mode: ScoreScale = "auto"): number {
  // Only a probabilities map proves the score is an index. A legend alone does
  // not: the Jev endpoint sends a sparse legend with an already-normalised
  // score, so keying detection on the legend would divide 0.91 into 0.23.
  const probabilityLevels = answer?.probabilities ? Object.keys(answer.probabilities).length : 0
  const scale = mode === "auto" ? (probabilityLevels > 1 ? "index" : "unit") : mode
  if (scale === "unit") return clamp01(answer?.score)
  const levels = probabilityLevels > 1 ? probabilityLevels : (scoreLevels(answer) ?? 5)
  return clamp01(Number(answer?.score ?? 0) / Math.max(1, levels - 1))
}

type FetchLike = typeof fetch

/**
 * Build a classifier that sends shell commands to Jev and returns structured
 * risk decisions. Each call is a single System One request; all questions are
 * answered in parallel by the model.
 */
export function createClassifier(options: JevOptions = {}) {
  const model = options.model ?? DEFAULT_MODEL
  const endpoint = options.endpoint ?? DEFAULT_ENDPOINT
  const apiKey = options.apiKey ?? process.env.OPENCODE_API_KEY ?? undefined
  const timeoutMs = options.timeoutMs ?? 10_000
  const scoreScale = options.scoreScale ?? "auto"
  const doFetch: FetchLike = options.fetch ?? fetch

  async function classify(state: string, signal?: AbortSignal): Promise<Classification> {
    if (!state || !state.trim()) throw new Error("jev: empty state")

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const onAbort = () => controller.abort()
    signal?.addEventListener("abort", onAbort, { once: true })

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      // Identify the client so the Zen service sees real agent traffic.
      "User-Agent": "opencode-auto-classifier/1.0",
    }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`

    try {
      const response = await doFetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ model, state, questions: buildQuestions() }),
        signal: controller.signal,
      })

      const text = await response.text()
      if (!response.ok) {
        throw new Error(`jev: HTTP ${response.status}: ${text.slice(0, 300)}`)
      }

      let body: any
      try {
        body = JSON.parse(text)
      } catch {
        throw new Error(`jev: invalid JSON response: ${text.slice(0, 200)}`)
      }

      const answers = body?.answers as JevAnswers | undefined
      if (!answers?.category || !answers?.risk) {
        throw new Error(`jev: unexpected response shape: ${text.slice(0, 200)}`)
      }

      const risk = normaliseScore(answers.risk, scoreScale)
      const levels = scoreLevels(answers.risk) ?? 5
      // Sparse legends are legitimate ({"0","4"}); index by the band the score
      // falls in, not by a hardcoded 5-level assumption.
      const riskLegend =
        answers.risk.legend?.[String(Math.round(risk * (levels - 1)))] ??
        answers.risk.legend?.["0"]

      return {
        command: state,
        model: body.model ?? model,
        category: answers.category.choice,
        categoryConfidence: clamp01(answers.category.confidence),
        risk,
        riskLegend,
        destructive: clamp01(answers.destructive?.noul),
        secretExposure: clamp01(answers.secret_exposure?.noul),
        answers,
        usage: body.usage,
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
    }
  }

  return { classify, model, endpoint }
}

export type Classifier = ReturnType<typeof createClassifier>

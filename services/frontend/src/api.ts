// Mirrors GET /api/status (docs/contratos.md). Dates arrive as ISO strings.
export type Phase = 'iniciando' | 'curando' | 'indexando' | 'listo';

export interface CleaningState {
  status: 'en_progreso' | 'terminado';
  startedAt?: string;
  finishedAt?: string;
  steps?: {
    rules?: 'pendiente' | 'en_progreso' | 'terminado';
    llm?: 'pendiente' | 'en_progreso' | 'terminado' | 'omitido' | 'fallido';
  };
  /** Present while a cleaning run is going; current/total count LLM batches (null for the rules). */
  progress?: { step: string; current: number | null; total: number | null };
}

export interface RecommenderState {
  status: 'esperando' | 'entrenando' | 'listo';
  trainedAt?: string;
  modelVersion?: string;
  dataWatermark?: string | null;
}

export interface SystemStatus {
  mongo: boolean;
  rabbitmq: boolean;
  counts: { movies: number | null; reviews: number | null; users: number | null };
  phase: Phase;
  cleaning: CleaningState | null;
  recommender: RecommenderState | null;
}

export async function fetchStatus(signal?: AbortSignal): Promise<SystemStatus> {
  const response = await fetch('/api/status', { signal });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return (await response.json()) as SystemStatus;
}

// Mirror GET /api/audit/summary and GET /api/audit/records (docs/contratos.md).
interface AuditStep {
  step: string;
  durationMs: number;
  changes: number;
}

export interface AuditRun {
  mode: 'completa' | 'solo_llm' | 'forzada';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  changes: number;
  llm: 'terminado' | 'omitido' | 'fallido' | null;
  steps: AuditStep[];
}

export interface AuditSummary {
  totals: Record<string, number>;
  movies: { before?: number; after: number };
  reviews: { before?: number; after: number };
  runs: AuditRun[];
  updatedAt: string;
}

export interface AuditRecord {
  _id: string;
  entity: 'movie' | 'review';
  entityId: string;
  rule: string;
  before: unknown;
  after: unknown;
  reason: string | null;
  at: string;
}

export interface AuditRecordsPage {
  items: AuditRecord[];
  page: number;
  pageSize: number;
  total: number;
}

interface AuditRecordsQuery {
  rule?: string;
  entity?: string;
  page: number;
}

/** null while the cleaning has not written its summary yet (404). */
export async function fetchAuditSummary(signal?: AbortSignal): Promise<AuditSummary | null> {
  const response = await fetch('/api/audit/summary', { signal });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return (await response.json()) as AuditSummary;
}

export async function fetchAuditRecords(query: AuditRecordsQuery, signal?: AbortSignal): Promise<AuditRecordsPage> {
  const params = new URLSearchParams({ page: String(query.page) });
  if (query.rule) params.set('rule', query.rule);
  if (query.entity) params.set('entity', query.entity);
  const response = await fetch(`/api/audit/records?${params}`, { signal });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return (await response.json()) as AuditRecordsPage;
}

// Catalog, reviews and recommendations (docs/contratos.md, "HTTP — gateway").
export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

/** Why a search result matched when it was not by title. */
export interface MatchReason {
  field: 'director' | 'cast' | 'genre' | 'year';
  value: string;
}

export interface MovieSummary {
  _id: string;
  title: string;
  year?: number | null;
  poster?: string | null;
  genres?: string[];
  imdb?: { rating?: number | null };
  match?: MatchReason;
}

export interface MovieDetail extends MovieSummary {
  plot?: string;
  fullplot?: string;
  cast?: string[];
  directors?: string[];
  writers?: string[];
  runtime?: number | null;
  rated?: string;
  countries?: string[];
  languages?: string[];
  released?: string;
  imdb?: { rating?: number | null; votes?: number | null };
}

export interface Review {
  _id: string;
  user_id: string | null;
  user_name?: string | null;
  rating: number | null;
  rating_imputed?: boolean;
  anonymous?: boolean;
  comment: string | null;
  date?: string | null;
  createdAt?: string;
}

export interface UserSummary {
  user_id: string;
  user_name: string | null;
  reviews: number;
}

/** Why a movie is recommended; `movieId` and `title` are the liked movie it is explained by (docs/contratos.md). */
export type Reason =
  | { type: 'porque_te_gusto' | 'joya_poco_vista'; movieId: string; title: string | null }
  | { type: 'mismo_director'; movieId: string; title: string | null; director: string }
  | { type: 'mismo_actor'; movieId: string; title: string | null; actor: string }
  | { type: 'gustos_parecidos' | 'popular' };

export interface RecommendedMovie {
  movieId: string;
  score: number;
  title: string | null;
  poster: string | null;
  year: number | null;
  genres: string[];
  imdb: { rating: number | null };
  reason?: Reason;
}

/**
 * Error with the gateway's status code, its user-facing message and its machine-readable cause:
 * `reason` when the body has one (e.g. `no_api_key`), otherwise its `error` code.
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly reason: string | null = null,
  ) {
    super(message);
  }
}

async function toApiError(response: Response): Promise<ApiError> {
  const body = (await response.json().catch(() => null)) as { message?: string; reason?: string; error?: string } | null;
  return new ApiError(response.status, body?.message ?? `HTTP ${response.status}`, body?.reason ?? body?.error ?? null);
}

export async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw await toApiError(response);
  return (await response.json()) as T;
}

interface NewReview {
  movieId: string;
  userId: string;
  rating: number;
  comment: string;
}

/** Resolves with the message id: the review is queued (202), not yet persisted. */
export async function postReview(review: NewReview): Promise<string> {
  const response = await fetch('/api/reviews', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(review),
  });
  if (response.status !== 202) throw await toApiError(response);
  return ((await response.json()) as { id: string }).id;
}

export type TargetLang = 'es' | 'pt' | 'fr' | 'it';

/** Who translated: Gemini, or the local model when Gemini could not answer. */
export type LlmProvider = 'gemini' | 'ollama';

export interface TranslatedText {
  key: string;
  text: string;
  cached: boolean;
  provider: LlmProvider;
  /** The text actually translated, when not the key's own: the local model gets the short `plot` instead of the `fullplot`. */
  sourceKey?: string;
}

/** One call for every visible text; keys the model could not translate are left out. */
export async function postTranslate(lang: TargetLang, keys: string[], signal?: AbortSignal): Promise<TranslatedText[]> {
  const response = await fetch('/api/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lang, keys }),
    signal,
  });
  if (!response.ok) throw await toApiError(response);
  return ((await response.json()) as { items: TranslatedText[] }).items;
}

// Chat with the film assistant (docs/contratos.md, POST /api/chat).
export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  messages: ChatTurn[];
  userId?: string;
  movieId?: string;
}

export interface ChatMovie {
  id: string;
  title: string;
  year: number | null;
  poster: string | null;
}

export interface ChatReply {
  reply: string;
  movies: ChatMovie[];
  toolsUsed: string[];
  provider: LlmProvider;
}

export interface ChatProgress {
  /** Each tool the assistant starts using. */
  onTool: (name: string) => void;
  /** The local model took over: its answers take longer. */
  onProvider: (provider: LlmProvider) => void;
}

type ChatEvent =
  | { type: 'tool'; name: string }
  | { type: 'provider'; provider: LlmProvider }
  | ({ type: 'reply' } & ChatReply)
  | { type: 'error'; reason?: string; message?: string };

/**
 * Sends the conversation and reads the NDJSON answer: `progress` hears of each tool the assistant
 * starts using and of a switch to the local model; the promise resolves with the reply. Errors (also one that arrives mid-stream) are ApiErrors.
 */
export async function postChat(request: ChatRequest, progress: ChatProgress, signal?: AbortSignal): Promise<ChatReply> {
  const response = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal,
  });
  if (!response.ok || !response.body) throw await toApiError(response);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    buffer += value ?? '';
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      const event = JSON.parse(line) as ChatEvent;
      if (event.type === 'tool') progress.onTool(event.name);
      else if (event.type === 'provider') progress.onProvider(event.provider);
      else if (event.type === 'reply')
        return { reply: event.reply, movies: event.movies, toolsUsed: event.toolsUsed, provider: event.provider };
      else throw new ApiError(503, event.message ?? 'El asistente no pudo responder.', event.reason ?? null);
    }
    if (done) throw new ApiError(503, 'La respuesta del asistente se cortó.', 'service_unavailable');
  }
}

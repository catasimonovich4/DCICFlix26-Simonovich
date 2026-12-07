import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Link, useMatch } from 'react-router';
import { ApiError, postChat, type ChatMovie, type ChatTurn, type LlmProvider, type MovieDetail } from '../api';
import { Poster } from '../components';
import { useCurrentUser } from '../current-user';
import { Logo } from '../Logo';
import { useSystemStatus } from '../system-status';
import { useApi } from '../use-api';
import { Markdown } from './markdown';
import '../styles/chat.css';

const STORAGE_KEY = 'dcic-flix.chat';
// What the gateway accepts: the last 10 turns, each of up to 1000 characters.
const MAX_TURNS = 10;
const MAX_MESSAGE = 1_000;
// Kept in sessionStorage; only the last MAX_TURNS are sent.
const MAX_STORED = 40;
const SMALL_SCREEN = '(max-width: 640px)';

interface Message extends ChatTurn {
  movies?: ChatMovie[];
  provider?: LlmProvider;
}

// The local model gathers its context in a moment and then takes a while to write.
const LOCAL_STATUS = 'El modelo local está escribiendo… puede tardar hasta un minuto';

const TOOL_STATUS: Record<string, string> = {
  search_movies: 'Buscando en el catálogo…',
  get_movie: 'Leyendo la ficha…',
  get_person: 'Buscando su filmografía…',
  get_user_history: 'Revisando tu historial…',
  get_recommendations: 'Consultando tus recomendaciones…',
  get_similar: 'Buscando películas parecidas…',
};

const FAILURES: Record<string, string> = {
  no_api_key: 'El asistente no está configurado: falta la clave del modelo de lenguaje (LLM_API_KEY).',
  quota_exhausted: 'Se agotó el cupo diario del modelo de lenguaje. Probá de nuevo mañana.',
  rate_limited: 'El modelo de lenguaje está recibiendo muchas consultas. Probá de nuevo en un minuto.',
  llm_unavailable: 'El modelo de lenguaje no está disponible en este momento. Probá de nuevo en unos minutos.',
  local_model_loading: 'El modelo local se está descargando, probá en unos minutos.',
  not_ready: 'El asistente se habilita cuando termina la curación.',
};

function failureMessage(err: unknown): string {
  if (!(err instanceof ApiError)) return 'No se pudo contactar al asistente. Probá de nuevo.';
  // The gateway's own messages (too many messages, invalid input) already say what to do.
  if (err.reason === 'too_many_requests' || err.reason === 'invalid_chat') return err.message;
  return (err.reason && FAILURES[err.reason]) ?? 'El asistente no está disponible en este momento.';
}

// sessionStorage can throw (private mode, disabled storage): the conversation then lives in memory.
function readStored(): Message[] {
  try {
    const parsed = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? '[]') as unknown;
    return Array.isArray(parsed) ? (parsed as Message[]) : [];
  } catch {
    return [];
  }
}

function store(messages: Message[]): void {
  try {
    if (messages.length) window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(messages.slice(-MAX_STORED)));
    else window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Not persisted; the conversation still works in memory.
  }
}

/** The turns to send: the last MAX_TURNS, starting with one of the user's, each cut to MAX_MESSAGE. */
function toSend(messages: Message[]): ChatTurn[] {
  const recent = messages.slice(-MAX_TURNS);
  const firstUser = recent.findIndex(({ role }) => role === 'user');
  return recent.slice(firstUser).map(({ role, content }) => ({ role, content: content.slice(0, MAX_MESSAGE) }));
}

function MovieCards({ movies, onMovieClick }: { movies: ChatMovie[]; onMovieClick: () => void }) {
  return (
    <ul className="chat-cards" aria-label="Películas mencionadas">
      {movies.map((movie) => (
        <li key={movie.id}>
          <Link to={`/movies/${movie.id}`} className="chat-card" onClick={onMovieClick}>
            <Poster src={movie.poster} title={movie.title} width={120} alt="" className="chat-card__poster" />
            <span className="chat-card__title">{movie.title}</span>
            <span className="chat-card__year">{movie.year ?? '—'}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export function ChatWidget() {
  const { isReady } = useSystemStatus();
  const { user } = useCurrentUser();
  const movieMatch = useMatch('/movies/:id');
  const routeMovieId = movieMatch?.params.id && /^[0-9a-f]{24}$/.test(movieMatch.params.id) ? movieMatch.params.id : null;

  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<Message[]>(readStored);
  const [text, setText] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The local model answered (or is answering) the last message: shown as a notice under the header.
  const [usingLocal, setUsingLocal] = useState(() => readStored().at(-1)?.provider === 'ollama');
  // The context chips can be removed; a new user or movie brings its chip back.
  const [hiddenUserId, setHiddenUserId] = useState<string | null>(null);
  const [hiddenMovieId, setHiddenMovieId] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const end = useRef<HTMLDivElement>(null);

  const contextUser = user && user.user_id !== hiddenUserId ? user : null;
  const contextMovieId = routeMovieId && routeMovieId !== hiddenMovieId ? routeMovieId : null;
  const { data: contextMovie } = useApi<MovieDetail>(open && contextMovieId ? `/api/movies/${contextMovieId}` : null);
  const sending = status !== null;
  const disabled = !isReady;

  useEffect(() => store(messages), [messages]);
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (open) end.current?.scrollIntoView({ block: 'end' });
  }, [open, messages, status, error]);
  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const closeOnSmallScreen = () => {
    if (window.matchMedia(SMALL_SCREEN).matches) setOpen(false);
  };

  const send = async (content: string) => {
    const question = content.trim().slice(0, MAX_MESSAGE);
    if (!question || sending || disabled) return;
    const history: Message[] = [...messages, { role: 'user', content: question }];
    setMessages(history);
    setText('');
    setError(null);
    setStatus('Pensando…');
    controller.current = new AbortController();
    let local = false;
    try {
      const answer = await postChat(
        {
          messages: toSend(history),
          ...(contextUser && { userId: contextUser.user_id }),
          ...(contextMovieId && { movieId: contextMovieId }),
        },
        {
          onTool: (tool) => setStatus(local ? LOCAL_STATUS : (TOOL_STATUS[tool] ?? 'Consultando…')),
          onProvider: (provider) => {
            local = provider === 'ollama';
            setUsingLocal(local);
            setStatus(LOCAL_STATUS);
          },
        },
        controller.current.signal,
      );
      setUsingLocal(answer.provider === 'ollama');
      setMessages([...history, { role: 'assistant', content: answer.reply, movies: answer.movies, provider: answer.provider }]);
    } catch (err) {
      if (controller.current.signal.aborted) return;
      // The question goes back to the box so it can be sent again.
      setMessages(messages);
      setText(question);
      setError(failureMessage(err));
    } finally {
      setStatus(null);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void send(text);
  };

  const onInputKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void send(text);
    }
  };

  const reset = () => {
    controller.current?.abort();
    setMessages([]);
    setUsingLocal(false);
    setError(null);
    setStatus(null);
    input.current?.focus();
  };

  const suggestions = [
    'Recomendame algo de ciencia ficción de los 90 con un giro',
    '¿Qué tienen en común Inception e Interstellar?',
    'Hablemos de las películas que vi',
    ...(contextMovieId ? ['Contame curiosidades del rodaje de esta película'] : []),
  ];

  if (!open) {
    return (
      <button type="button" className="chat-fab" onClick={() => setOpen(true)} aria-label="Abrir el asistente cinéfilo" title="Asistente cinéfilo">
        <Logo variant="icon" alt="" />
      </button>
    );
  }

  return (
    <aside className="chat-panel" role="dialog" aria-label="Asistente cinéfilo">
      <header className="chat-panel__head">
        <Logo variant="icon" animated={sending} alt="" className="chat-panel__logo" />
        <div className="chat-panel__titles">
          <h2 className="brand-heading">Asistente cinéfilo</h2>
          {messages.length > 0 || error ? (
            <button type="button" className="link-button" onClick={reset}>
              Nueva conversación
            </button>
          ) : (
            <span className="hint">Películas, directores y lo que viste</span>
          )}
        </div>
        <button type="button" className="icon-button" onClick={() => setOpen(false)} aria-label="Cerrar el asistente">
          ×
        </button>
      </header>

      {(contextUser || contextMovieId) && (
        <ul className="chat-context" aria-label="Contexto de la conversación">
          {contextUser && (
            <li className="chip chip--accent">
              Conversando como <em>{contextUser.user_name ?? contextUser.user_id}</em>
              <button type="button" onClick={() => setHiddenUserId(contextUser.user_id)} aria-label="Conversar sin usuario">
                ×
              </button>
            </li>
          )}
          {contextMovieId && (
            <li className="chip chip--accent">
              Sobre: <em>{contextMovie?.title ?? 'esta película'}</em>
              <button type="button" onClick={() => setHiddenMovieId(contextMovieId)} aria-label="Conversar sin esta película">
                ×
              </button>
            </li>
          )}
        </ul>
      )}

      {usingLocal && (
        <p className="chat-local-notice" role="status">
          Usando el modelo local: las respuestas pueden ser más lentas y simples.
        </p>
      )}

      <div className="chat-panel__body" aria-live="polite">
        {disabled && (
          <p className="chat-locked">
            <span aria-hidden="true">🔒</span> El asistente se habilita cuando termina la curación.
          </p>
        )}
        {!disabled && messages.length === 0 && (
          <div className="chat-welcome">
            <p>¡Hola! Soy tu asistente cinéfilo. Conozco el catálogo y lo que reseñaste: preguntame lo que quieras.</p>
            <ul className="chat-suggestions" aria-label="Sugerencias">
              {suggestions.map((suggestion) => (
                <li key={suggestion}>
                  <button type="button" className="chip" onClick={() => void send(suggestion)}>
                    {suggestion}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {messages.map((message, index) => (
          <div key={index} className={`chat-message chat-message--${message.role}`}>
            {message.role === 'user' ? (
              <p>{message.content}</p>
            ) : (
              <>
                <Markdown text={message.content} onMovieClick={closeOnSmallScreen} />
                {message.movies && message.movies.length > 0 && <MovieCards movies={message.movies} onMovieClick={closeOnSmallScreen} />}
                {message.provider === 'ollama' && <span className="chat-message__provider">Respuesta del modelo local</span>}
              </>
            )}
          </div>
        ))}
        {status && (
          <p className="chat-status" role="status">
            <span className="chat-status__dots" aria-hidden="true" />
            {status}
          </p>
        )}
        {error && (
          <p className="chat-error" role="alert">
            {error}
          </p>
        )}
        <div ref={end} />
      </div>

      <form className="chat-panel__form" onSubmit={submit}>
        <textarea
          ref={input}
          rows={2}
          maxLength={MAX_MESSAGE}
          placeholder={disabled ? 'Disponible cuando termine la curación' : 'Escribí tu pregunta…'}
          aria-label="Tu mensaje"
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onInputKey}
          disabled={disabled}
        />
        <button type="submit" className="button" disabled={disabled || sending || !text.trim()}>
          Enviar
        </button>
      </form>
      <p className="chat-panel__disclaimer">Respuestas generadas por IA; pueden contener errores.</p>
    </aside>
  );
}

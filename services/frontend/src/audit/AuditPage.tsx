import { Fragment, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { fetchAuditRecords, fetchAuditSummary, type AuditRecord, type AuditRecordsPage, type AuditSummary } from '../api';
import { Footer } from '../components';
import { Logo } from '../Logo';
import { StartupProgress } from '../startup';
import '../styles/audit.css';
import '../styles/header.css';
import { useSystemStatus } from '../system-status';
import { LLM_STATUS_LABELS, RULES, RUN_MODE_LABELS, STEP_LABELS, ruleLabel } from './rules';

const numberFormat = new Intl.NumberFormat('es-AR');
const dateFormat = new Intl.DateTimeFormat('es-AR', { dateStyle: 'short', timeStyle: 'medium' });

function formatNumber(value: number | undefined): string {
  return value === undefined ? '—' : numberFormat.format(value);
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function formatValue(value: unknown): string {
  return value === null || value === undefined ? 'null' : JSON.stringify(value, null, 2);
}

function BeforeAfter({ label, before, after }: { label: string; before?: number; after: number }) {
  return (
    <div className="stat">
      <dt>{label}</dt>
      <dd>
        {formatNumber(before)} <span className="stat__arrow">→</span> {formatNumber(after)}
      </dd>
    </div>
  );
}

function SummaryPanel({ summary }: { summary: AuditSummary }) {
  const runs = [...summary.runs].reverse();
  return (
    <>
      <dl className="counts">
        <BeforeAfter label="Películas (antes → después)" before={summary.movies.before} after={summary.movies.after} />
        <BeforeAfter label="Reseñas (antes → después)" before={summary.reviews.before} after={summary.reviews.after} />
      </dl>

      <h2 className="section-title">Correcciones por regla</h2>
      <ul className="rule-cards">
        {RULES.map((rule) => (
          <li key={rule.id} className="rule-card">
            <span className="rule-card__total">{formatNumber(summary.totals[rule.id] ?? 0)}</span>
            <span className="rule-card__label">{rule.label}</span>
            <code className="rule-card__id">{rule.id}</code>
          </li>
        ))}
      </ul>

      <h2 className="section-title">Corridas</h2>
      {runs.map((run) => (
        <details key={run.startedAt} className="run" open={run === runs[0]}>
          <summary>
            {RUN_MODE_LABELS[run.mode] ?? run.mode} — {dateFormat.format(new Date(run.startedAt))} —{' '}
            {formatDuration(run.durationMs)} — {formatNumber(run.changes)} cambios
            {run.llm && ` — IA: ${LLM_STATUS_LABELS[run.llm] ?? run.llm}`}
          </summary>
          <table className="table">
            <thead>
              <tr>
                <th>Paso</th>
                <th className="num">Duración</th>
                <th className="num">Documentos modificados</th>
              </tr>
            </thead>
            <tbody>
              {run.steps.map((step) => (
                <tr key={step.step}>
                  <td>{STEP_LABELS[step.step] ?? step.step}</td>
                  <td className="num">{formatDuration(step.durationMs)}</td>
                  <td className="num">{formatNumber(step.changes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ))}
    </>
  );
}

function RecordDetail({ record }: { record: AuditRecord }) {
  const before = record.before as { comment?: unknown } | null;
  const isLlm = record.rule === 'rating_imputed_llm' || record.rule === 'rating_imputation_failed';
  return (
    <div className="record-detail">
      {isLlm && typeof before?.comment === 'string' && (
        <p>
          <strong>Comentario original:</strong> {before.comment}
        </p>
      )}
      {isLlm && record.reason && (
        <p>
          <strong>Justificación de la IA:</strong> {record.reason}
        </p>
      )}
      <div className="record-detail__diff">
        <div>
          <h3>Antes</h3>
          <pre>{formatValue(record.before)}</pre>
        </div>
        <div>
          <h3>Después</h3>
          <pre>{formatValue(record.after)}</pre>
        </div>
      </div>
    </div>
  );
}

function RecordsPanel({ reloadKey }: { reloadKey: string }) {
  const [rule, setRule] = useState('');
  const [entity, setEntity] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<AuditRecordsPage | null>(null);
  const [error, setError] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchAuditRecords({ rule, entity, page }, controller.signal)
      .then((next) => {
        setData(next);
        setError(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [rule, entity, page, reloadKey]);

  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const visibleRules = RULES.filter((option) => !entity || option.entity === entity);

  return (
    <section className="audit__records">
      <h2 className="section-title">Registros</h2>
      <div className="filters">
        <label>
          Entidad
          <select
            value={entity}
            onChange={(event) => {
              setEntity(event.target.value);
              setRule('');
              setPage(1);
            }}
          >
            <option value="">Todas</option>
            <option value="movie">Películas</option>
            <option value="review">Reseñas</option>
          </select>
        </label>
        <label>
          Regla
          <select
            value={rule}
            onChange={(event) => {
              setRule(event.target.value);
              setPage(1);
            }}
          >
            <option value="">Todas</option>
            {visibleRules.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        {data && <span className="hint">{formatNumber(data.total)} registros</span>}
      </div>

      {error && <p className="error">No se pudieron cargar los registros.</p>}
      {data && (
        <>
          <div className="table-wrap">
          <table className="table table--records">
            <thead>
              <tr>
                <th>Regla</th>
                <th>Entidad</th>
                <th>Id</th>
                <th>Fecha</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((record) => (
                <Fragment key={record._id}>
                  <tr
                    className="record-row"
                    aria-expanded={expanded === record._id}
                    tabIndex={0}
                    onClick={() => setExpanded(expanded === record._id ? null : record._id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') setExpanded(expanded === record._id ? null : record._id);
                    }}
                  >
                    <td>{ruleLabel(record.rule)}</td>
                    <td>{record.entity === 'movie' ? 'Película' : 'Reseña'}</td>
                    <td>
                      <code>{record.entityId}</code>
                    </td>
                    <td>{dateFormat.format(new Date(record.at))}</td>
                  </tr>
                  {expanded === record._id && (
                    <tr>
                      <td colSpan={4}>
                        <RecordDetail record={record} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
          </div>
          <div className="pagination">
            <button type="button" className="button button--ghost" disabled={page <= 1} onClick={() => setPage(page - 1)}>
              ‹ Anterior
            </button>
            <span>
              Página <strong>{page}</strong> de {pages}
            </span>
            <button type="button" className="button button--ghost" disabled={page >= pages} onClick={() => setPage(page + 1)}>
              Siguiente ›
            </button>
          </div>
        </>
      )}
    </section>
  );
}

export function AuditPage() {
  const { status } = useSystemStatus();
  const [summary, setSummary] = useState<AuditSummary | null>(null);
  const [error, setError] = useState(false);
  const cleaning = status?.cleaning;
  const inProgress = cleaning?.status !== 'terminado';
  // Reload when a cleaning run finishes; the status poller already tracks it.
  const reloadKey = `${cleaning?.status ?? ''}|${cleaning?.finishedAt ?? ''}`;

  useEffect(() => {
    const controller = new AbortController();
    fetchAuditSummary(controller.signal)
      .then((next) => {
        setSummary(next);
        setError(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [reloadKey]);

  return (
    <>
      {/* Logo only: the public navigation (search, user) does not apply to this page. */}
      <header className="header header--solid">
        <div className="header__inner">
          <Link to="/explorar" className="header__logo" aria-label="DCIC-Flix26, ir a Explorar">
            <Logo variant="full" alt="" className="header__logo-full" />
            <Logo variant="icon" alt="" className="header__logo-icon" />
          </Link>
          <span className="chip chip--accent">Ruta interna</span>
        </div>
      </header>
      <StartupProgress />
      <main className="page audit">
        <p className="audit__eyebrow">Agente de limpieza</p>
        <h1 className="audit__title brand-heading">Auditoría de limpieza</h1>
        {status && inProgress && (
          <p className="notice" role="status">
            La limpieza del catálogo todavía está en curso. Los datos se actualizan cuando termine.
          </p>
        )}
        {cleaning?.steps?.llm && (
          <p className="hint">Paso de IA: {LLM_STATUS_LABELS[cleaning.steps.llm] ?? cleaning.steps.llm}</p>
        )}
        {error && <p className="error">No se pudo cargar el resumen de la auditoría.</p>}
        {summary ? <SummaryPanel summary={summary} /> : !error && !inProgress && <p>No hay auditoría registrada.</p>}
        {summary && <RecordsPanel reloadKey={reloadKey} />}
      </main>
      <Footer />
    </>
  );
}

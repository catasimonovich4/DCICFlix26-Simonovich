import { useEffect, useRef, useState } from 'react';
import type { SystemStatus } from './api';
import { Logo } from './Logo';
import { useSystemStatus } from './system-status';
import './styles/startup.css';

const SPLASH_FADE_MS = 400;
const READY_CELEBRATION_MS = 2_800;

/** Full-screen logo only until the first /api/status answer; on a warm start that is a few hundred ms. */
export function Splash() {
  const { settled } = useSystemStatus();
  const [mounted, setMounted] = useState(true);

  useEffect(() => {
    if (!settled) return;
    const timer = window.setTimeout(() => setMounted(false), SPLASH_FADE_MS);
    return () => window.clearTimeout(timer);
  }, [settled]);

  if (!mounted) return null;
  return (
    <div className={settled ? 'splash splash--leaving' : 'splash'} role="status" aria-label="Cargando DCIC-Flix26">
      <Logo variant="icon" animated alt="" className="splash__logo" />
      <span className="splash__name brand-heading" aria-hidden="true">
        DCIC <span>/</span> FLIX26
      </span>
    </div>
  );
}

const STAGES = ['Normalizando', 'Deduplicando', 'Reseñas', 'Imputando con IA', 'Entrenando recomendador', 'Listo'];
const LLM_STAGE = 3;
const TRAINING_STAGE = 4;
const READY_STAGE = STAGES.length - 1;

// cleaning.progress.step (docs/contratos.md) → stage of the list above.
const STEP_STAGE: Record<string, number> = {
  normalizar_peliculas: 0,
  deduplicar_peliculas: 1,
  normalizar_resenas: 2,
  comentarios_basura: 2,
  resenas_huerfanas: 2,
  votos_duplicados: 2,
  imputacion_llm: LLM_STAGE,
};

interface Stage {
  index: number;
  /** "lote x de y" while the LLM step runs. */
  detail: string | null;
  /** 0–1 across all the stages, for the bar. */
  fraction: number;
}

function currentStage(status: SystemStatus): Stage {
  if (status.phase === 'listo') return { index: READY_STAGE, detail: null, fraction: 1 };
  if (status.phase === 'indexando') return { index: TRAINING_STAGE, detail: null, fraction: TRAINING_STAGE / READY_STAGE };

  const progress = status.cleaning?.progress;
  let index = 0;
  if (progress && progress.step in STEP_STAGE) index = STEP_STAGE[progress.step]!;
  else if (status.cleaning?.steps?.rules === 'terminado') index = LLM_STAGE;

  let detail: string | null = null;
  let within = 0;
  if (index === LLM_STAGE && progress?.total) {
    const current = Math.min(progress.current ?? 0, progress.total);
    detail = `lote ${current} de ${progress.total}`;
    within = current / progress.total;
  }
  return { index, detail, fraction: (index + within) / READY_STAGE };
}

/**
 * Cold start progress: a floating card (a bar on mobile) that never blocks the catalog. When the
 * phase reaches "listo" during the visit it shows "¡Listo!" briefly; the controls unlock on their own.
 */
export function StartupProgress() {
  const { status } = useSystemStatus();
  const [collapsed, setCollapsed] = useState(false);
  const [celebrating, setCelebrating] = useState(false);
  const sawStartup = useRef(false);
  const phase = status?.phase;

  useEffect(() => {
    if (!phase) return;
    if (phase !== 'listo') {
      sawStartup.current = true;
      return;
    }
    if (!sawStartup.current) return;
    sawStartup.current = false;
    setCelebrating(true);
    const timer = window.setTimeout(() => setCelebrating(false), READY_CELEBRATION_MS);
    return () => window.clearTimeout(timer);
  }, [phase]);

  if (!status || (status.phase === 'listo' && !celebrating)) return null;

  const stage = currentStage(status);
  const ready = stage.index === READY_STAGE;
  const title = ready ? '¡Listo!' : status.phase === 'iniciando' ? 'Preparando el catálogo' : 'Curando el catálogo';
  const now = ready ? 'Recomendaciones y calificaciones habilitadas.' : `${STAGES[stage.index]}${stage.detail ? ` · ${stage.detail}` : '…'}`;

  return (
    <aside
      className={`startup${collapsed ? ' startup--collapsed' : ''}${ready ? ' startup--ready' : ''}`}
      aria-label="Progreso del arranque"
    >
      <div className="startup__head">
        {ready ? (
          <span className="startup__check" aria-hidden="true">
            ✓
          </span>
        ) : (
          <Logo variant="icon" animated alt="" className="startup__logo" />
        )}
        <div className="startup__text">
          <strong className="startup__title">{title}</strong>
          <span className="startup__now" role="status">
            {now}
          </span>
        </div>
        {!ready && (
          <button
            type="button"
            className="startup__toggle"
            aria-expanded={!collapsed}
            aria-label={collapsed ? 'Ver etapas' : 'Ocultar etapas'}
            onClick={() => setCollapsed((value) => !value)}
          >
            {collapsed ? '▴' : '▾'}
          </button>
        )}
      </div>
      <div
        className="startup__bar"
        role="progressbar"
        aria-label="Avance del arranque"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(stage.fraction * 100)}
      >
        <span style={{ width: `${Math.max(4, stage.fraction * 100)}%` }} />
      </div>
      {!collapsed && !ready && (
        <ol className="startup__stages">
          {STAGES.map((label, index) => {
            const state = index < stage.index ? 'done' : index === stage.index ? 'active' : 'pending';
            return (
              <li key={label} className={`startup__stage startup__stage--${state}`} aria-current={state === 'active' ? 'step' : undefined}>
                <span className="startup__dot" aria-hidden="true" />
                {label}
                {state === 'active' && stage.detail && <span className="startup__detail">{stage.detail}</span>}
              </li>
            );
          })}
        </ol>
      )}
      {!ready && <p className="startup__note">Mientras tanto podés explorar el catálogo y leer las fichas.</p>}
    </aside>
  );
}

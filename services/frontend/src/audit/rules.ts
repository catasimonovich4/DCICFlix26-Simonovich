// Display names for the audit_log rules (docs/contratos.md), in pipeline order.
export const RULES: { id: string; label: string; entity: 'movie' | 'review' }[] = [
  { id: 'title_trimmed', label: 'Títulos con espacios sobrantes', entity: 'movie' },
  { id: 'year_normalized', label: 'Años normalizados', entity: 'movie' },
  { id: 'runtime_normalized', label: 'Duraciones normalizadas', entity: 'movie' },
  { id: 'genres_normalized', label: 'Géneros normalizados', entity: 'movie' },
  { id: 'imdb_normalized', label: 'Datos de IMDb normalizados', entity: 'movie' },
  { id: 'movie_deduplicated', label: 'Películas duplicadas fusionadas', entity: 'movie' },
  { id: 'title_from_duplicate', label: 'Títulos tomados de una copia duplicada', entity: 'movie' },
  { id: 'review_anonymized', label: 'Reseñas anónimas', entity: 'review' },
  { id: 'rating_normalized', label: 'Notas convertidas a número', entity: 'review' },
  { id: 'rating_out_of_range', label: 'Notas fuera de rango', entity: 'review' },
  { id: 'date_normalized', label: 'Fechas normalizadas', entity: 'review' },
  { id: 'junk_comment', label: 'Comentarios basura', entity: 'review' },
  { id: 'orphan_review_removed', label: 'Reseñas huérfanas eliminadas', entity: 'review' },
  { id: 'duplicate_vote_resolved', label: 'Votos duplicados resueltos', entity: 'review' },
  { id: 'rating_imputed_llm', label: 'Notas inferidas por IA', entity: 'review' },
  { id: 'rating_imputation_failed', label: 'Notas que la IA no pudo inferir', entity: 'review' },
];

export function ruleLabel(id: string): string {
  return RULES.find((rule) => rule.id === id)?.label ?? id;
}

export const STEP_LABELS: Record<string, string> = {
  normalizar_peliculas: 'Normalizar películas',
  deduplicar_peliculas: 'Deduplicar películas',
  normalizar_resenas: 'Normalizar reseñas',
  comentarios_basura: 'Comentarios basura',
  resenas_huerfanas: 'Reseñas huérfanas',
  votos_duplicados: 'Votos duplicados',
  imputacion_llm: 'Imputación con IA',
};

export const RUN_MODE_LABELS: Record<string, string> = {
  completa: 'Limpieza completa',
  solo_llm: 'Solo paso de IA pendiente',
  forzada: 'Corrida forzada',
};

export const LLM_STATUS_LABELS: Record<string, string> = {
  pendiente: 'pendiente',
  en_progreso: 'en curso',
  terminado: 'terminado',
  omitido: 'omitido (sin clave de API)',
  fallido: 'fallido (se reintenta en el próximo arranque)',
};

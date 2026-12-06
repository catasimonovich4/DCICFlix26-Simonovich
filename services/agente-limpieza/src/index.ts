import { config } from './config.js';
import { logger } from './logger.js';
import { connectMongo } from './mongo.js';
import { runCleaning, type RunMode } from './pipeline.js';
import { markCleaningDataChanged, markCleaningFinished, markCleaningStarted, readCleaning, type CleaningState } from './system-state.js';

const LLM_RETRYABLE = new Set(['pendiente', 'en_progreso', 'omitido', 'fallido']);

function chooseMode(cleaning: CleaningState | null): RunMode | null {
  if (cleaning?.status !== 'terminado') return 'completa';
  if (config.cleaningForce) return 'forzada';
  const llm = cleaning.steps?.llm;
  if (llm && LLM_RETRYABLE.has(llm)) {
    if (config.llmApiKey) return 'solo_llm';
    logger.warn({ llm }, 'Rating imputation is pending; set LLM_API_KEY to run it on the next start');
  }
  return null;
}

const { client, db } = await connectMongo(config.mongoUrl, config.mongoDb);

try {
  const mode = chooseMode(await readCleaning(db));
  if (!mode) {
    logger.info('Datos ya saneados, nada que hacer');
  } else if (mode === 'completa') {
    await markCleaningStarted(db);
    logger.info('Cleaning started');
    await runCleaning(db, mode);
    await markCleaningFinished(db);
    logger.info('Cleaning finished');
  } else {
    logger.info({ mode }, 'Cleaning already finished, running again');
    const changes = await runCleaning(db, mode);
    if (changes > 0) await markCleaningDataChanged(db);
  }
} catch (err) {
  logger.error({ err }, 'Cleaning failed');
  process.exitCode = 1;
} finally {
  await client.close();
}

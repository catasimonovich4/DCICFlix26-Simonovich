import { pino } from 'pino';
import { config } from './config.js';

// Same line format as the recomendador's Python logger: level as a label, ISO time.
export const logger = pino({
  level: config.logLevel,
  base: { service: 'agente-limpieza' },
  formatters: { level: (label) => ({ level: label }) },
  timestamp: pino.stdTimeFunctions.isoTime,
});

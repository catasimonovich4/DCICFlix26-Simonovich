import { runCleaning } from './cleaning.js';
import { config } from './config.js';
import { logger } from './logger.js';
import { connectMongo } from './mongo.js';
import { isCleaningFinished, markCleaningFinished, markCleaningStarted } from './system-state.js';

const { client, db } = await connectMongo(config.mongoUrl, config.mongoDb);

try {
  if (await isCleaningFinished(db)) {
    logger.info('Datos ya saneados, nada que hacer');
  } else {
    await markCleaningStarted(db);
    logger.info('Cleaning started');
    await runCleaning(db);
    await markCleaningFinished(db);
    logger.info('Cleaning finished');
  }
} catch (err) {
  logger.error({ err }, 'Cleaning failed');
  process.exitCode = 1;
} finally {
  await client.close();
}

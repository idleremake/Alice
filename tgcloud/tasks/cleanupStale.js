import { cleanupStale } from '../lib/engine.js';

export default async function () {
  await cleanupStale();
}

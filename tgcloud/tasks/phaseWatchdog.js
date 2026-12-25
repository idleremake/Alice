import { watchdog } from '../lib/engine.js';

export default async function () {
  await watchdog();
}

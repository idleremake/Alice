import { dispatchMessage } from '../lib/commands.js';

export default async function (message) {
  await dispatchMessage(message);
}

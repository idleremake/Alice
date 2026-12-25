import { sendHtml } from '../lib/telegram.js';
import { ensureBotSettings } from '../lib/settings.js';

export default async function (update) {
  await ensureBotSettings();
  const status = update.new_chat_member?.status;
  const chat = update.chat;
  if (!chat || (chat.type !== 'group' && chat.type !== 'supergroup')) return;
  if (status === 'member' || status === 'administrator') {
    await sendHtml(
      chat.id,
      "Alice is here. Give me <b>Pin Messages</b>, then run /startgame when you're ready.",
    );
  }
}

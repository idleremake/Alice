import { api } from 'sdk';
import { castVote } from '../lib/engine.js';
import { sendRich, sendHtml } from '../lib/telegram.js';
import { helpBlocks, HELP_FALLBACK } from '../lib/commands.js';

export default async function (query) {
  const data = query.data || '';

  if (data === 'show_help') {
    await api.answerCallbackQuery({ callback_query_id: query.id });
    const chatId = query.message?.chat?.id || query.from.id;
    await sendRich(chatId, helpBlocks(), { fallback_text: HELP_FALLBACK });
    return;
  }

  if (data === 'noop') {
    await api.answerCallbackQuery({ callback_query_id: query.id });
    return;
  }

  if (data.startsWith('vote:')) {
    const parts = data.split(':');
    const gameId = parts[1];
    const targetId = Number(parts[2]);
    const result = await castVote({
      gameId,
      voterId: query.from.id,
      targetId,
    });

    if (result.ok) {
      await api.answerCallbackQuery({ callback_query_id: query.id });
      const name = result.target?.firstName || 'that player';
      try {
        await api.editMessageText({
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          text: `Voted for <b>${name}</b>. Hope you're right.`,
          parse_mode: 'HTML',
        });
      } catch {
        await sendHtml(query.from.id, `Voted for <b>${name}</b>. Hope you're right.`);
      }
      return;
    }

    const alerts = {
      missing: 'This game no longer exists.',
      phase: 'Vote failed — the voting phase is over.',
      self: 'Voting for yourself? Really?',
      already: 'You already voted. No take-backs.',
      no_answer: "You didn't submit an answer, so you don't get to vote.",
      not_in: "You're not in this game.",
      invalid_target: 'That player is not in this game.',
    };
    await api.answerCallbackQuery({
      callback_query_id: query.id,
      text: alerts[result.error] || 'Vote failed.',
      show_alert: true,
    });
    return;
  }

  await api.answerCallbackQuery({ callback_query_id: query.id });
}

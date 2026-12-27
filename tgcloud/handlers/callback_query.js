import { api } from 'sdk';
import { castVote } from '../lib/engine.js';
import { showHelpFromCallback, showStartFromCallback } from '../lib/commands.js';
import { htmlEmoji } from '../lib/emoji.js';

export default async function (query) {
  const data = query.data || '';

  if (data === 'show_help') {
    await api.answerCallbackQuery({ callback_query_id: query.id });
    await showHelpFromCallback(query);
    return;
  }

  if (data === 'show_start') {
    await api.answerCallbackQuery({ callback_query_id: query.id });
    await showStartFromCallback(query);
    return;
  }

  if (data === 'noop') {
    await api.answerCallbackQuery({ callback_query_id: query.id });
    return;
  }

  if (data.startsWith('vote:')) {
    const parts = data.split(':');
    const gameId = parts[1];
    const round = Number(parts[2]);
    const targetId = Number(parts[3]);
    if (!gameId || parts.length < 4 || !Number.isFinite(round) || !Number.isFinite(targetId)) {
      await api.answerCallbackQuery({
        callback_query_id: query.id,
        text: 'That vote button is out of date.',
        show_alert: true,
      });
      return;
    }
    const result = await castVote({
      gameId,
      voterId: query.from.id,
      targetId,
      round,
    });

    if (result.ok) {
      await api.answerCallbackQuery({ callback_query_id: query.id });
      const name = result.target?.firstName || 'that player';
      const confirm = `${htmlEmoji('thumbsUp')} Voted for <b>${name}</b>. Hope you're right.`;
      try {
        if (query.message?.ephemeral_message_id) {
          await api.editEphemeralMessageText({
            chat_id: query.message.chat.id,
            receiver_user_id: query.from.id,
            ephemeral_message_id: query.message.ephemeral_message_id,
            text: confirm,
            parse_mode: 'HTML',
          });
        } else if (query.message) {
          await api.editMessageText({
            chat_id: query.message.chat.id,
            message_id: query.message.message_id,
            text: confirm,
            parse_mode: 'HTML',
          });
        }
      } catch {
        // Vote is already recorded and the callback is answered.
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
      stale: 'That vote is from an old round.',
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

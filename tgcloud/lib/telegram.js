import { api, BotApiError } from 'sdk';
import { ENABLE_WIDGETS, EFFECTS } from './config.js';
import { rich } from './rich.js';
import { iconId } from './emoji.js';

export async function safeApi(method, params) {
  try {
    return await api[method](params);
  } catch (err) {
    if (err instanceof BotApiError && (err.code === 400 || err.code === 403)) {
      console.warn(method, err.description);
      return null;
    }
    throw err;
  }
}

export async function sendHtml(chatId, text, extra = {}) {
  return api.sendMessage({
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    ...extra,
  });
}

export async function sendRich(chatId, blocks, extra = {}) {
  const { fallback_text, fallback_reply_markup, ...apiExtra } = extra;
  try {
    return await api.sendRichMessage({
      chat_id: chatId,
      rich_message: rich(blocks),
      ...apiExtra,
    });
  } catch (err) {
    if (err instanceof BotApiError) {
      console.warn('sendRichMessage failed, falling back to HTML', err.description);
      const htmlExtra = { ...apiExtra };
      if (fallback_reply_markup) htmlExtra.reply_markup = fallback_reply_markup;
      return sendHtml(chatId, fallback_text || 'Alice update', htmlExtra);
    }
    throw err;
  }
}

export async function sendDm(userId, text, extra = {}) {
  return safeApi('sendMessage', {
    chat_id: userId,
    text,
    parse_mode: 'HTML',
    message_effect_id: extra.message_effect_id,
    reply_markup: extra.reply_markup,
  });
}

export async function sendDmRich(userId, blocks, extra = {}) {
  try {
    return await api.sendRichMessage({
      chat_id: userId,
      rich_message: rich(blocks),
      message_effect_id: extra.message_effect_id || EFFECTS.party,
      reply_markup: extra.reply_markup,
    });
  } catch (err) {
    if (err instanceof BotApiError) {
      return sendDm(userId, extra.fallback_text || 'Alice', extra);
    }
    throw err;
  }
}

/** Group error / status visible only to one user. */
export async function sendEphemeral(chatId, userId, text, extra = {}) {
  const params = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    ephemeral_message_parameters: {
      receiver_user_id: userId,
      ...(extra.callback_query_id ? { callback_query_id: extra.callback_query_id } : {}),
    },
  };
  if (extra.reply_markup) params.reply_markup = extra.reply_markup;
  try {
    return await api.sendMessage(params);
  } catch (err) {
    if (err instanceof BotApiError) {
      return sendDm(userId, text, extra);
    }
    throw err;
  }
}

export async function sendEphemeralRich(chatId, userId, blocks, extra = {}) {
  const { fallback_text, fallback_reply_markup, reply_markup, ...apiExtra } = extra;
  try {
    return await api.sendRichMessage({
      chat_id: chatId,
      rich_message: rich(blocks),
      ephemeral_message_parameters: { receiver_user_id: userId },
      ...apiExtra,
      ...(reply_markup ? { reply_markup } : {}),
    });
  } catch (err) {
    if (err instanceof BotApiError) {
      console.warn('sendRichMessage failed, falling back to ephemeral HTML', err.description);
      return sendEphemeral(chatId, userId, fallback_text || 'Status', {
        reply_markup: fallback_reply_markup || reply_markup,
      });
    }
    throw err;
  }
}

export async function pinMessage(chatId, messageId) {
  return safeApi('pinChatMessage', {
    chat_id: chatId,
    message_id: messageId,
    disable_notification: true,
  });
}

export async function unpinMessage(chatId, messageId) {
  if (!messageId) return null;
  return safeApi('unpinChatMessage', {
    chat_id: chatId,
    message_id: messageId,
  });
}

export async function reactJoin(chatId, messageId) {
  if (!messageId) return null;
  // Prefer the AdaptivePixelEmoji star; custom emoji reactions only work when the
  // chat allows them (or the emoji is already on the message), so fall back to 🎉.
  let custom = null;
  try {
    custom = await safeApi('setMessageReaction', {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: 'custom_emoji', custom_emoji_id: iconId('star') }],
    });
  } catch (err) {
    console.warn('custom emoji reaction failed', err?.description || err?.message);
  }
  if (custom) return custom;
  return safeApi('setMessageReaction', {
    chat_id: chatId,
    message_id: messageId,
    reaction: [{ type: 'emoji', emoji: '🎉' }],
  });
}

export async function editJoinMessage(chatId, messageId, blocks, replyMarkup) {
  try {
    return await api.editMessageText({
      chat_id: chatId,
      message_id: messageId,
      rich_message: rich(blocks),
      reply_markup: replyMarkup,
    });
  } catch (err) {
    if (err instanceof BotApiError) return null;
    throw err;
  }
}

export async function getChatMember(chatId, userId) {
  return safeApi('getChatMember', { chat_id: chatId, user_id: userId });
}

export async function getMe() {
  return api.getMe();
}

/** Widgets stay disabled unless ENABLE_WIDGETS is true. */
export async function maybeSendWidget(chatId, html) {
  if (!ENABLE_WIDGETS) return null;
  return safeApi('sendWidget', { chat_id: chatId, widget: { html } });
}

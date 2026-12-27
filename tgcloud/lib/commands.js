import { db } from 'sdk';
import { eq } from 'sdk/db';
import { sudoUsers } from '../schema.js';
import {
  DEFAULT_ROUNDS, MAX_ROUNDS, ISSUES_LINK, EFFECTS, ANSWER_MAX_CHARS, GLOBAL_CHAT_ID,
} from './config.js';
import { parseCommand, isGroup, displayName, escapeHtml, clampInt } from './util.js';
import {
  heading, paragraph, expandableQuote, buttons, urlButton, callbackButton,
  table, cell, inlineKeyboard, inlineButton,
} from './rich.js';
import {
  sendHtml, sendRich, sendDm, sendEphemeral, sendEphemeralRich, maybeSendWidget,
  editRichMessage, editEphemeralRich, editHtmlText, editEphemeralHtml,
} from './telegram.js';
import { canManageGame, isSudo } from './permissions.js';
import { ensureBotSettings } from './settings.js';
import { addCustomQuestion, disableQuestion, listQuestions } from './questions.js';
import { topScores, getPlayer, listActivePlayers, getAnswer, listVotes } from './store.js';
import {
  createGame, joinGame, leaveGame, kickPlayer, extendJoin, forceStart, endGame,
  submitAnswer, getActiveGameByChat, getActiveGameByUser, getGameById,
} from './engine.js';
import { clock } from './clock.js';
import { richEmoji, htmlEmoji, iconId } from './emoji.js';

function helpHtml() {
  return `${htmlEmoji('chat')} <b>Alice — Social Deduction Game</b>

Everyone gets the same question — except one person who gets a slightly different one. Answers go public. Players vote. The imposter just has to not get caught.

<b>How a round goes</b>
Game starts → players join via the pinned button → questions appear privately in the group → answers go in my DM → everything is revealed in the group → voting happens privately in the group via ephemeral messages → results drop → repeat.

${htmlEmoji('index')} <b>Commands</b>
/startgame [1-10] — open a lobby
/extend [seconds] — add time to joining
/forcestart — start immediately
/endgame — stop the game and unpin
/leave — leave the current game
/kick — reply or /kick user_id
/mystatus — private status in the group
/leaderboard — group scores; add global
/addquestion — category | crew | imposter

Extend, forcestart, endgame, and kick are restricted to the host, group admins, and sudo users. 3 players minimum.`;
}

const HELP_FALLBACK = helpHtml();

function helpBlocks({ back = false } = {}) {
  const blocks = [
    heading([richEmoji('chat'), ' Alice — Social Deduction Game'], 2),
    paragraph('Everyone gets the same question — except one person who gets a slightly different one. Answers go public. Players vote. The imposter just has to not get caught.'),
    expandableQuote([
      paragraph('Game starts → players join via the pinned button → questions appear privately in the group → answers go in my DM → everything is revealed in the group → voting happens privately in the group via ephemeral messages → results drop → repeat.'),
    ], 'How a round goes'),
    table([
      [cell('Command', { header: true }), cell('Who', { header: true }), cell('What', { header: true })],
      [cell('/startgame [1-10]'), cell('Anyone in a group'), cell('Open a lobby')],
      [cell('/extend [seconds]'), cell('Host, admins, sudo'), cell('Add time to joining')],
      [cell('/forcestart'), cell('Host, admins, sudo'), cell('Start immediately')],
      [cell('/endgame'), cell('Host, admins, sudo'), cell('Stop the game and unpin')],
      [cell('/leave'), cell('Players'), cell('Leave the current game')],
      [cell('/kick'), cell('Host, admins, sudo'), cell('Reply or /kick user_id')],
      [cell('/mystatus'), cell('Players'), cell('Private status in the group')],
      [cell('/leaderboard'), cell('Anyone'), cell('Group scores; add global')],
      [cell('/addquestion'), cell('Sudo'), cell('category | crew | imposter')],
    ], [richEmoji('index'), ' Commands']),
    paragraph('Extend, forcestart, endgame, and kick are restricted to the host, group admins, and sudo users. 3 players minimum.'),
  ];
  if (back) {
    blocks.push(buttons([callbackButton([richEmoji('chat'), ' Back'], 'show_start', 'primary')]));
  }
  return blocks;
}

function startIntroBlocks(user) {
  return [
    heading([richEmoji('chat'), ` Hey ${displayName(user)}`], 2),
    paragraph("I'm Alice — your game host, whether you like it or not."),
    expandableQuote([
      paragraph('I run a social deduction game. Everyone gets the same question, except one player who gets a slightly different one. Your job is to figure out who that is before they fool everyone.'),
    ], 'What is this?'),
    paragraph('Add me to a group and use /startgame.'),
    buttons([
      callbackButton([richEmoji('bookmark'), ' Help & Rules?'], 'show_help', 'primary'),
      urlButton([richEmoji('alert'), ' Any Issues?'], ISSUES_LINK),
    ]),
  ];
}

function startIntroHtml(user) {
  const name = escapeHtml(displayName(user));
  return `${htmlEmoji('chat')} <b>Hey ${name}</b>

I'm <b>Alice</b> — your game host, whether you like it or not.

<b>What is this?</b>
I run a social deduction game. Everyone gets the same question, except one player who gets a slightly different one. Your job is to figure out who that is before they fool everyone.

Add me to a group and use /startgame.`;
}

function startIntroFallback(user) {
  return {
    fallback_text: startIntroHtml(user),
    fallback_reply_markup: inlineKeyboard([[
      inlineButton('Help & Rules?', 'show_help', { style: 'primary', icon_custom_emoji_id: iconId('bookmark') }),
      { text: 'Any Issues?', url: ISSUES_LINK, icon_custom_emoji_id: iconId('alert') },
    ]]),
  };
}

function helpFallbackMarkup({ back = false } = {}) {
  if (!back) return undefined;
  return inlineKeyboard([[
    inlineButton('Back', 'show_start', { style: 'primary', icon_custom_emoji_id: iconId('chat') }),
  ]]);
}

/** Leading alert emoji for errors, unless the message already carries its own custom emoji. */
function withErrorEmoji(text) {
  return String(text).startsWith('<tg-emoji') ? text : `${htmlEmoji('alert')} ${text}`;
}

async function replyError(message, text) {
  if (isGroup(message.chat) && message.from) {
    await sendEphemeral(message.chat.id, message.from.id, withErrorEmoji(text));
    return;
  }
  await sendHtml(message.chat.id, withErrorEmoji(text));
}

/** One-user HTML notice: ephemeral in a group, normal otherwise. */
async function replyPersonal(message, text, extra = {}) {
  if (isGroup(message.chat) && message.from) {
    await sendEphemeral(message.chat.id, message.from.id, text, extra);
    return;
  }
  await sendHtml(message.chat.id, text, extra);
}

/** One-user rich notice: ephemeral in a group, normal otherwise. */
async function replyPersonalRich(message, blocks, extra = {}) {
  if (isGroup(message.chat) && message.from) {
    await sendEphemeralRich(message.chat.id, message.from.id, blocks, extra);
    return;
  }
  await sendRich(message.chat.id, blocks, extra);
}

async function requireGroup(message) {
  if (!isGroup(message.chat)) {
    await sendHtml(message.chat.id, `${htmlEmoji('blocked')} This only works in a group. Go find some people.`);
    return false;
  }
  return true;
}

async function requireManage(message, game) {
  const ok = await canManageGame(game, message.from.id);
  if (!ok) {
    await replyError(message, `${htmlEmoji('blocked')} Host, admins, or sudo only.`);
    return false;
  }
  return true;
}

export async function handleStart(message) {
  await ensureBotSettings();
  const payload = (message.text || '').split(/\s+/)[1] || '';

  if (payload.startsWith('join_')) {
    const gameId = payload.slice(5);
    const result = await joinGame({ gameId, user: message.from });
    if (result.ok) {
      await sendDm(
        message.from.id,
        `${htmlEmoji('thumbsUp')} You're in — <b>${escapeHtml(result.game.chatName)}</b>.\n\nStay here. Your question appears privately in the group when the game starts. Answer in this DM.`,
        { message_effect_id: EFFECTS.thumbsUp },
      );
      return;
    }
    const map = {
      missing: "That game doesn't exist or already ended.",
      closed: "Join phase is over. You're late.",
      already: "You're already in. Relax.",
      other_game: "You're already in another active game. Finish or /leave that one first.",
    };
    await sendHtml(message.chat.id, `${htmlEmoji('alert')} ${map[result.error] || "That game doesn't exist or already ended."}`);
    return;
  }

  if (message.write_access_allowed?.inviter) {
    await sendDm(
      message.from.id,
      `Hey <b>${escapeHtml(displayName(message.from))}</b> — you were invited to Alice.\n\nAdd me to a group and use /startgame. Invite link: <code>https://t.me/botinvite/${(await import('./telegram.js').then((m) => m.getMe())).username}</code>`,
      { message_effect_id: EFFECTS.party },
    );
  }

  await sendRich(message.chat.id, startIntroBlocks(message.from), {
    ...startIntroFallback(message.from),
    message_effect_id: message.chat.type === 'private' ? EFFECTS.party : undefined,
  });
  await maybeSendWidget(message.chat.id, '<p>Alice</p>');
}

export async function handleHelp(message) {
  await replyPersonalRich(message, helpBlocks(), { fallback_text: HELP_FALLBACK });
}

async function editQueryMessage(query, blocks, extra) {
  const msg = query.message;
  if (!msg?.chat) return null;
  // Group rich edits report success but replace AdaptivePixelEmoji with Unicode.
  // HTML edits with <tg-emoji> keep the custom emoji in groups and supergroups.
  if (isGroup(msg.chat)) {
    const markup = extra.fallback_reply_markup || extra.reply_markup;
    if (msg.ephemeral_message_id) {
      return editEphemeralHtml(
        msg.chat.id,
        query.from.id,
        msg.ephemeral_message_id,
        extra.fallback_text || 'Alice',
        { reply_markup: markup },
      );
    }
    if (msg.message_id) {
      return editHtmlText(msg.chat.id, msg.message_id, extra.fallback_text || 'Alice', {
        reply_markup: markup,
      });
    }
    return null;
  }
  if (msg.ephemeral_message_id) {
    return editEphemeralRich(msg.chat.id, query.from.id, msg.ephemeral_message_id, blocks, extra);
  }
  if (msg.message_id) {
    return editRichMessage(msg.chat.id, msg.message_id, blocks, extra);
  }
  return null;
}

async function sendHelpFallback(query, blocks, extra) {
  const chat = query.message?.chat;
  if (chat && isGroup(chat) && query.from) {
    await sendEphemeralRich(chat.id, query.from.id, blocks, extra);
    return;
  }
  await sendRich(chat?.id || query.from.id, blocks, extra);
}

export async function showHelpFromCallback(query) {
  const blocks = helpBlocks({ back: true });
  const extra = {
    fallback_text: helpHtml(),
    fallback_reply_markup: helpFallbackMarkup({ back: true }),
  };
  const edited = await editQueryMessage(query, blocks, extra);
  if (!edited) await sendHelpFallback(query, blocks, extra);
}

export async function showStartFromCallback(query) {
  const blocks = startIntroBlocks(query.from);
  const extra = startIntroFallback(query.from);
  const edited = await editQueryMessage(query, blocks, extra);
  if (!edited) {
    const chat = query.message?.chat;
    if (chat && isGroup(chat) && query.from) {
      await sendEphemeralRich(chat.id, query.from.id, blocks, extra);
      return;
    }
    await sendRich(chat?.id || query.from.id, blocks, extra);
  }
}

export async function handleStartGame(message, args) {
  if (!(await requireGroup(message))) return;
  let rounds = DEFAULT_ROUNDS;
  if (args[0]) {
    const n = Number.parseInt(args[0], 10);
    if (!Number.isFinite(n) || n < 1 || n > MAX_ROUNDS) {
      await replyError(message, 'Usage: /startgame [1–10]');
      return;
    }
    rounds = n;
  }
  const result = await createGame({
    chatId: message.chat.id,
    chatName: message.chat.title || 'this chat',
    hostId: message.from.id,
    rounds,
  });
  if (!result.ok) {
    await replyError(message, "There's already a game running here. Patience.");
  }
}

export async function handleExtend(message, args) {
  if (!(await requireGroup(message))) return;
  const game = await getActiveGameByChat(message.chat.id);
  if (!game) {
    await replyError(message, 'Nothing to extend right now.');
    return;
  }
  if (!(await requireManage(message, game))) return;
  const seconds = args[0] ? clampInt(args[0], 5, 120, 20) : 20;
  const result = await extendJoin({ chatId: message.chat.id, seconds });
  if (!result.ok) {
    await replyError(message, 'Nothing to extend right now.');
    return;
  }
  await sendHtml(
    message.chat.id,
    `${htmlEmoji('ok')} Extended by <b>${result.added}s</b>. Join window now closes in <b>${Math.max(0, result.remaining)}s</b>.`,
  );
}

export async function handleForceStart(message) {
  if (!(await requireGroup(message))) return;
  const game = await getActiveGameByChat(message.chat.id);
  if (!game) {
    await replyError(message, 'No join phase to force-start.');
    return;
  }
  if (!(await requireManage(message, game))) return;
  const result = await forceStart({ chatId: message.chat.id });
  if (!result.ok) {
    await replyError(message, 'No join phase to force-start.');
    return;
  }
  await sendHtml(message.chat.id, `${htmlEmoji('ok')} Join window closed. Starting now.`);
}

export async function handleEndGame(message) {
  if (!(await requireGroup(message))) return;
  const game = await getActiveGameByChat(message.chat.id);
  if (!game) {
    await replyError(message, 'No active game here.');
    return;
  }
  if (!(await requireManage(message, game))) return;
  await endGame({ chatId: message.chat.id, reason: 'Game ended.' });
}

export async function handleLeave(message) {
  const chatId = isGroup(message.chat) ? message.chat.id : undefined;
  const result = await leaveGame({ userId: message.from.id, chatId });
  if (!result.ok) {
    await replyError(message, "You're not in an active game.");
    return;
  }
  await sendHtml(message.chat.id, `${htmlEmoji('ok')} ${escapeHtml(displayName(message.from))} left the game.`);
}

function resolveKickTarget(message, args) {
  if (message.reply_to_message?.from && !message.reply_to_message.from.is_bot) {
    return message.reply_to_message.from.id;
  }
  if (args[0] && /^\d+$/.test(args[0])) return Number(args[0]);
  return null;
}

export async function handleKick(message, args) {
  if (!(await requireGroup(message))) return;
  const game = await getActiveGameByChat(message.chat.id);
  if (!game) {
    await replyError(message, 'No active game here.');
    return;
  }
  if (!(await requireManage(message, game))) return;
  const targetId = resolveKickTarget(message, args);
  if (!targetId) {
    await replyError(message, 'Reply to the player or use /kick <user_id>.');
    return;
  }
  const result = await kickPlayer({
    chatId: message.chat.id,
    actorId: message.from.id,
    targetId,
    canManage: true,
  });
  if (!result.ok) {
    await replyError(message, result.error === 'host' ? "You can't kick the host." : 'That player is not in the game.');
    return;
  }
  await sendHtml(message.chat.id, `${escapeHtml(result.player.firstName)} was removed from the game.`);
}

export async function handleMyStatus(message) {
  const game = isGroup(message.chat)
    ? await getActiveGameByChat(message.chat.id)
    : await getActiveGameByUser(message.from.id);
  if (!game) {
    await replyError(message, "You're not in an active game.");
    return;
  }
  const player = await getPlayer(game.gameId, message.from.id);
  const answered = game.currentRound
    ? await getAnswer(game.gameId, game.currentRound, message.from.id)
    : null;
  const votes = game.currentRound ? await listVotes(game.gameId, game.currentRound) : [];
  const voted = votes.some((v) => v.voterId === message.from.id);
  const remaining = Math.max(0, (game.phaseEndsAt || game.joinEndsAt || 0) - clock.now());
  const role = player?.active
    ? (game.imposterId === message.from.id && game.state !== 'joining' ? 'You have a question in DM.' : 'Active player')
    : 'Not in this game';

  const blocks = [
    heading([richEmoji('bookmark'), ' Your status'], 3),
    table([
      [cell('Field', { header: true }), cell('Value', { header: true })],
      [cell('Game'), cell(game.gameId)],
      [cell('Phase'), cell(game.state)],
      [cell('Round'), cell(`${game.currentRound}/${game.rounds}`)],
      [cell('Time left'), cell(`${remaining}s`)],
      [cell('You'), cell(role)],
      [cell('Answered'), cell(answered ? 'Yes' : 'No')],
      [cell('Voted'), cell(voted ? 'Yes' : 'No')],
    ]),
  ];
  const fallback = `Game ${game.gameId} · ${game.state} · round ${game.currentRound}/${game.rounds} · ${remaining}s left`;
  await replyPersonalRich(message, blocks, { fallback_text: fallback });
}

export async function handleLeaderboard(message, args) {
  const global = (args[0] || '').toLowerCase() === 'global';
  const chatId = global || !isGroup(message.chat) ? GLOBAL_CHAT_ID : message.chat.id;
  const rows = await topScores(chatId, 10);
  const title = chatId === GLOBAL_CHAT_ID ? 'Global leaderboard' : 'Group leaderboard';
  const tableRows = [[
    cell('#', { header: true }),
    cell('Player', { header: true }),
    cell([richEmoji('coin'), ' Points'], { header: true, align: 'right' }),
    cell('Caught', { header: true, align: 'right' }),
  ]];
  rows.forEach((r, i) => {
    tableRows.push([
      cell(i === 0 ? [richEmoji('crown'), ' 1'] : String(i + 1)),
      cell(r.displayName),
      cell(String(r.points), { align: 'right' }),
      cell(String(r.impostersCaught), { align: 'right' }),
    ]);
  });
  if (!rows.length) {
    await sendHtml(message.chat.id, `${htmlEmoji('trophy')} ${title}: no scores yet.`);
    return;
  }
  await sendRich(message.chat.id, [
    heading([richEmoji('trophy'), ' ', title], 2),
    table(tableRows, title),
  ], { fallback_text: title });
}

export async function handleAddQuestion(message, argText) {
  if (!(await isSudo(message.from.id))) {
    await replyError(message, `${htmlEmoji('blocked')} Sudo only.`);
    return;
  }
  const parts = argText.split('|').map((s) => s.trim()).filter(Boolean);
  if (parts.length < 3) {
    await replyError(message, 'Usage: /addquestion category | crew question | imposter question');
    return;
  }
  const row = await addCustomQuestion({
    category: parts[0],
    question: parts[1],
    imposterQuestion: parts[2],
    createdBy: message.from.id,
  });
  await replyPersonal(message, `Saved question #${row.id} in <b>${escapeHtml(row.category)}</b>.`);
}

export async function handleDelQuestion(message, args) {
  if (!(await isSudo(message.from.id))) {
    await replyError(message, `${htmlEmoji('blocked')} Sudo only.`);
    return;
  }
  const id = Number.parseInt(args[0], 10);
  if (!id) {
    await replyError(message, 'Usage: /delquestion <id>');
    return;
  }
  const row = await disableQuestion(id);
  await replyPersonal(message, row ? `Disabled question #${id}.` : `No question #${id}.`);
}

export async function handleListQuestions(message, args) {
  if (!(await isSudo(message.from.id))) {
    await replyError(message, `${htmlEmoji('blocked')} Sudo only.`);
    return;
  }
  const rows = await listQuestions(args[0]);
  const tableRows = [[
    cell('ID', { header: true }),
    cell('Category', { header: true }),
    cell('Question', { header: true }),
  ]];
  for (const q of rows.slice(0, 30)) {
    tableRows.push([cell(String(q.id)), cell(q.category), cell(q.question)]);
  }
  await replyPersonalRich(message, [
    heading('Questions', 2),
    table(tableRows, `${rows.length} enabled`),
  ], { fallback_text: `${rows.length} questions` });
}

export async function handleAddSudo(message, args) {
  if (!(await isSudo(message.from.id))) {
    await replyError(message, `${htmlEmoji('blocked')} Sudo only.`);
    return;
  }
  const id = Number.parseInt(args[0], 10);
  if (!id) {
    await replyError(message, 'Usage: /addsudo <user_id>');
    return;
  }
  const existing = await db.select().from(sudoUsers).where(eq(sudoUsers.userId, id)).get();
  await db.insert(sudoUsers)
    .values({ userId: id, addedAt: clock.now() })
    .onConflictDoNothing()
    .run();
  if (existing) {
    await replyPersonal(message, `User ${id} is already sudo.`);
    return;
  }
  await replyPersonal(message, `Added sudo user ${id}.`);
}

export async function handleDmText(message) {
  const text = (message.text || '').trim();
  if (!text) return;
  const game = await getActiveGameByUser(message.from.id);
  if (!game) {
    await sendHtml(message.chat.id, "You're not in any active game right now.");
    return;
  }
  if (game.state === 'answering') {
    const result = await submitAnswer({ userId: message.from.id, text });
    if (result.ok) {
      await sendDm(message.from.id, `${htmlEmoji('thumbsUp')} Answer received. Now we wait for the others.`, {
        message_effect_id: EFFECTS.thumbsUp,
      });
      return;
    }
    const map = {
      already: 'Already got your answer. Sit tight.',
      too_long: `Keep it under ${ANSWER_MAX_CHARS} characters.`,
      empty: 'Send a real answer.',
      phase: "Couldn't record that. Answer phase may be over.",
    };
    await sendHtml(message.chat.id, map[result.error] || "Couldn't record that.");
    return;
  }
  if (game.state === 'voting') {
    await sendHtml(message.chat.id, "Use the vote buttons. That's what they're there for.");
    return;
  }
  await sendHtml(message.chat.id, 'Nothing to do right now. Hang on.');
}

export async function handleInviteWriteAccess(message) {
  if (!message.write_access_allowed?.inviter) return false;
  await ensureBotSettings();
  const me = await (await import('./telegram.js')).getMe();
  await sendDm(
    message.from.id,
    `Welcome to Alice. You were invited by the bot owner.\n\nShare this invite link: https://t.me/botinvite/${me.username}\nAdd me to a group and run /startgame.`,
    { message_effect_id: EFFECTS.party },
  );
  return true;
}

export async function dispatchMessage(message) {
  if (message.write_access_allowed) {
    await handleInviteWriteAccess(message);
    if (!message.text) return;
  }

  const parsed = parseCommand(message.text);
  if (parsed) {
    const { command, args, argText } = parsed;
    if (command === 'start') return handleStart(message);
    if (command === 'help') return handleHelp(message);
    if (command === 'startgame') return handleStartGame(message, args);
    if (command === 'extend') return handleExtend(message, args);
    if (command === 'forcestart') return handleForceStart(message);
    if (command === 'endgame') return handleEndGame(message);
    if (command === 'leave') return handleLeave(message);
    if (command === 'kick') return handleKick(message, args);
    if (command === 'mystatus') return handleMyStatus(message);
    if (command === 'leaderboard') return handleLeaderboard(message, args);
    if (command === 'addquestion') return handleAddQuestion(message, argText);
    if (command === 'delquestion') return handleDelQuestion(message, args);
    if (command === 'listquestions') return handleListQuestions(message, args);
    if (command === 'addsudo') return handleAddSudo(message, args);
    return;
  }

  if (message.chat?.type === 'private') {
    return handleDmText(message);
  }
}

export { helpBlocks, HELP_FALLBACK, getGameById, listActivePlayers, startIntroBlocks };

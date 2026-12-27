import { db, tasks } from 'sdk';
import { and, eq } from 'sdk/db';
import { players, answers, votes, roundResults } from '../schema.js';
import {
  JOIN_DURATION, ANSWER_DURATION, VOTE_DURATION, BETWEEN_ROUNDS, JOIN_TICK_SECONDS,
  EXTEND_DEFAULT, EXTEND_MIN, EXTEND_MAX, DEFAULT_ROUNDS, MAX_ROUNDS, MIN_PLAYERS,
  ANSWER_MAX_CHARS, STATES, EFFECTS,
} from './config.js';
import { clock } from './clock.js';
import { randomId, mention, escapeHtml, displayName } from './util.js';
import {
  heading, paragraph, table, cell, spoiler, expandableQuote, buttons,
  urlButton, callbackButton, inlineKeyboard, inlineButton, footer, divider,
} from './rich.js';
import {
  sendRich, sendHtml, sendEphemeral, sendEphemeralRich, pinMessage, unpinMessage, reactJoin,
  editJoinMessage, getMe,
} from './telegram.js';
import { pickQuestion, pickImposter } from './questions.js';
import { withLock, markOnce, clearOnce } from './locks.js';
import {
  getGameById, getActiveGameByChat, getActiveGameByUser, listActivePlayers, getPlayer,
  listAnswers, listVotes, getAnswer, touchGame, casPhase, insertGame, claimChat, claimUser,
  releaseChat, releaseUser, releaseGameUsers, bumpScores, usedIds,
} from './store.js';
import { richEmoji, htmlEmoji, iconId } from './emoji.js';

function joinBlocks(game, remaining, joinUrl) {
  return [
    heading([richEmoji('fire'), ' A new game is starting.'], 2),
    paragraph(`Rounds: ${game.rounds}  ·  ID: ${game.gameId}`),
    paragraph('Press the button below to join. You will confirm in my DM.'),
    paragraph([richEmoji('hourglass'), ` Join window closes in ${remaining}s.`]),
    buttons([urlButton([richEmoji('plus'), ' Join Game'], joinUrl, 'primary')]),
  ];
}

async function joinUrlFor(gameId) {
  const me = await getMe();
  return `https://t.me/${me.username}?start=join_${gameId}`;
}

async function scheduleJoinTimers(game) {
  const delay = Math.max(0, game.joinEndsAt - clock.now());
  await tasks.enqueue('endJoin', {
    gameId: game.gameId,
    token: game.phaseToken,
    endsAt: game.joinEndsAt,
  }, { delay });
  await tasks.enqueue('tickJoin', {
    gameId: game.gameId,
    token: game.phaseToken,
  }, { delay: Math.min(JOIN_TICK_SECONDS, delay || JOIN_TICK_SECONDS) });
}

export async function createGame({ chatId, chatName, hostId, rounds }) {
  const existing = await getActiveGameByChat(chatId);
  if (existing) return { ok: false, error: 'already_running' };

  const nRounds = Math.max(1, Math.min(MAX_ROUNDS, rounds || DEFAULT_ROUNDS));
  let gameId = randomId();
  for (let i = 0; i < 12; i++) {
    if (!(await getGameById(gameId))) break;
    gameId = randomId();
  }

  const claimed = await claimChat(chatId, gameId);
  if (!claimed) return { ok: false, error: 'already_running' };

  const now = clock.now();
  const joinEndsAt = now + JOIN_DURATION;
  let game;
  try {
    game = await insertGame({
      gameId,
      chatId,
      chatName: chatName || 'this chat',
      hostId,
      rounds: nRounds,
      currentRound: 0,
      state: STATES.JOINING,
      joinEndsAt,
      phaseEndsAt: joinEndsAt,
      phaseToken: 1,
      usedQuestionIds: [],
      usedImposterIds: [],
      createdAt: now,
      updatedAt: now,
    });
  } catch (err) {
    await releaseChat(chatId);
    throw err;
  }

  const url = await joinUrlFor(gameId);
  const remaining = Math.max(0, joinEndsAt - clock.now());
  const msg = await sendRich(chatId, joinBlocks(game, remaining, url), {
    fallback_text: `<b>A new game is starting.</b>\nRounds: ${nRounds}\nJoin window closes in ${remaining}s.`,
    reply_markup: inlineKeyboard([[{ text: 'Join Game', url, style: 'primary', icon_custom_emoji_id: iconId('plus') }]]),
  });
  if (msg?.message_id) {
    await pinMessage(chatId, msg.message_id);
    game = await touchGame(gameId, { joinMessageId: msg.message_id });
  }

  await scheduleJoinTimers(game);
  return { ok: true, game };
}

export async function joinGame({ gameId, user }) {
  const game = await getGameById(gameId);
  if (!game || game.state === STATES.ENDED) return { ok: false, error: 'missing' };
  if (game.state !== STATES.JOINING) return { ok: false, error: 'closed' };
  if (clock.now() > game.joinEndsAt) return { ok: false, error: 'closed' };

  const already = await getPlayer(gameId, user.id);
  if (already?.active) return { ok: false, error: 'already' };

  const other = await getActiveGameByUser(user.id);
  if (other && other.gameId !== gameId) return { ok: false, error: 'other_game', other };

  const claimed = await claimUser(user.id, gameId, game.chatId);
  if (!claimed) {
    const again = await getActiveGameByUser(user.id);
    if (again?.gameId === gameId) return { ok: false, error: 'already' };
    return { ok: false, error: 'other_game', other: again };
  }

  if (already && !already.active) {
    await db.update(players).set({
      active: true,
      firstName: displayName(user),
      username: user.username || null,
    }).where(eq(players.id, already.id)).run();
  } else {
    try {
      await db.insert(players).values({
        gameId,
        userId: user.id,
        firstName: displayName(user),
        username: user.username || null,
        active: true,
        joinedAt: clock.now(),
      }).run();
    } catch {
      await releaseUser(user.id);
      return { ok: false, error: 'already' };
    }
  }

  const roster = await listActivePlayers(gameId);
  await sendHtml(
    game.chatId,
    `${htmlEmoji('thumbsUp')} ${mention(displayName(user), user.id)} joined. <i>${roster.length} player${roster.length === 1 ? '' : 's'} in.</i>`,
  );
  await reactJoin(game.chatId, game.joinMessageId);
  return { ok: true, game, count: roster.length };
}

export async function leaveGame({ userId, chatId }) {
  const game = chatId
    ? await getActiveGameByChat(chatId)
    : await getActiveGameByUser(userId);
  if (!game) return { ok: false, error: 'none' };
  const player = await getPlayer(game.gameId, userId);
  if (!player || !player.active) return { ok: false, error: 'not_in' };

  await db.update(players).set({ active: false }).where(eq(players.id, player.id)).run();
  await releaseUser(userId);

  const latest = await getGameById(game.gameId);
  if (!latest || latest.state === STATES.ENDED || latest.state === STATES.JOINING) {
    return { ok: true, game: latest || game, player };
  }

  const roster = await listActivePlayers(game.gameId);
  if (roster.length < MIN_PLAYERS) {
    await endGame({
      chatId: latest.chatId,
      reason: 'Not enough players left. Game ended.',
    });
    return { ok: true, game: latest, player, ended: true };
  }

  const midRound = latest.state === STATES.ANSWERING || latest.state === STATES.VOTING;
  if (midRound && latest.imposterId === userId) {
    await abortRoundAfterImposterExit(latest, player);
    return { ok: true, game: latest, player, roundAborted: true };
  }

  if (latest.state === STATES.ANSWERING) {
    await maybeFinishAnswers(game.gameId);
  } else if (latest.state === STATES.VOTING) {
    await maybeFinishVotes(game.gameId);
  }
  return { ok: true, game: latest, player };
}

async function abortRoundAfterImposterExit(game, player) {
  await sendHtml(
    game.chatId,
    `${mention(player.firstName, player.userId)} was the imposter and left. This round is cancelled — no imposter win.`,
  );

  try {
    await db.insert(roundResults).values({
      gameId: game.gameId,
      round: game.currentRound,
      imposterId: game.imposterId,
      caught: true,
      voteTally: {},
    }).run();
  } catch {
    // Result already recorded for this round.
  }

  const now = clock.now();
  const nextState = game.currentRound >= game.rounds ? STATES.ENDED : STATES.BETWEEN_ROUNDS;
  const moved = await casPhase(game.gameId, game.state, game.phaseToken, {
    state: nextState,
    phaseEndsAt: now + BETWEEN_ROUNDS,
  });
  if (!moved) return;

  if (nextState === STATES.ENDED) {
    await finishGame(moved);
  } else {
    await sendHtml(game.chatId, 'Next round in <b>5 seconds.</b>');
    await tasks.enqueue('nextRound', {
      gameId: game.gameId,
      token: moved.phaseToken,
    }, { delay: BETWEEN_ROUNDS });
  }
}

export async function kickPlayer({ chatId, actorId, targetId, canManage }) {
  const game = await getActiveGameByChat(chatId);
  if (!game) return { ok: false, error: 'none' };
  if (!canManage) return { ok: false, error: 'forbidden' };
  if (targetId === game.hostId && actorId !== game.hostId) {
    return { ok: false, error: 'host' };
  }
  return leaveGame({ userId: targetId, chatId });
}

export async function extendJoin({ chatId, seconds }) {
  const game = await getActiveGameByChat(chatId);
  if (!game || game.state !== STATES.JOINING) return { ok: false, error: 'none' };
  const add = Math.max(EXTEND_MIN, Math.min(EXTEND_MAX, seconds || EXTEND_DEFAULT));
  const joinEndsAt = game.joinEndsAt + add;
  const updated = await touchGame(game.gameId, { joinEndsAt, phaseEndsAt: joinEndsAt });
  await tasks.enqueue('endJoin', {
    gameId: game.gameId,
    token: updated.phaseToken,
    endsAt: joinEndsAt,
  }, { delay: Math.max(0, joinEndsAt - clock.now()) });
  return { ok: true, game: updated, added: add, remaining: joinEndsAt - clock.now() };
}

export async function forceStart({ chatId }) {
  const game = await getActiveGameByChat(chatId);
  if (!game || game.state !== STATES.JOINING) return { ok: false, error: 'none' };
  await touchGame(game.gameId, { joinEndsAt: clock.now(), phaseEndsAt: clock.now() });
  await tasks.enqueue('endJoin', {
    gameId: game.gameId,
    token: game.phaseToken,
    endsAt: clock.now(),
    forced: true,
  });
  return { ok: true, game };
}

export async function endGame({ chatId, reason }) {
  const game = await getActiveGameByChat(chatId);
  if (!game) return { ok: false, error: 'none' };
  const ended = await casPhase(game.gameId, game.state, game.phaseToken, {
    state: STATES.ENDED,
    phaseEndsAt: clock.now(),
  });
  if (!ended) {
    const latest = await getGameById(game.gameId);
    if (!latest || latest.state === STATES.ENDED) {
      await unpinMessage(game.chatId, game.joinMessageId);
      return { ok: true, game: latest || game };
    }
    return { ok: false, error: 'race' };
  }
  await unpinMessage(game.chatId, game.joinMessageId);
  await releaseGameUsers(game.gameId);
  await releaseChat(game.chatId);
  if (reason !== 'silent') {
    await sendHtml(game.chatId, reason || 'Game ended.');
  }
  return { ok: true, game: ended };
}

export async function tickJoin(input) {
  const game = await getGameById(input.gameId);
  if (!game || game.state !== STATES.JOINING) return { ok: false, skipped: true };
  if (game.phaseToken !== input.token) return { ok: false, skipped: true };

  const remaining = Math.max(0, game.joinEndsAt - clock.now());
  if (game.joinMessageId) {
    const url = await joinUrlFor(game.gameId);
    await editJoinMessage(
      game.chatId,
      game.joinMessageId,
      joinBlocks(game, remaining, url),
      inlineKeyboard([[{ text: 'Join Game', url, style: 'primary', icon_custom_emoji_id: iconId('plus') }]]),
    );
  }
  if (remaining > 0 && game.state === STATES.JOINING) {
    await tasks.enqueue('tickJoin', {
      gameId: game.gameId,
      token: game.phaseToken,
    }, { delay: Math.min(JOIN_TICK_SECONDS, remaining) });
  }
  return { ok: true, remaining };
}

export async function endJoin(input) {
  const lock = await withLock(`lock:join:${input.gameId}:${input.token}:${input.endsAt || 0}`, 30, async () => {
    const game = await getGameById(input.gameId);
    if (!game || game.state !== STATES.JOINING) return { skipped: true };
    if (game.phaseToken !== input.token) return { skipped: true };

    const now = clock.now();
    if (!input.forced && now < game.joinEndsAt) {
      await tasks.enqueue('endJoin', {
        gameId: game.gameId,
        token: game.phaseToken,
        endsAt: game.joinEndsAt,
      }, { delay: Math.max(1, game.joinEndsAt - now) });
      return { deferred: true };
    }

    const roster = await listActivePlayers(game.gameId);
    const reachable = [];
    const failed = [];
    for (const p of roster) {
      const sent = await sendEphemeral(
        game.chatId,
        p.userId,
        `Get ready, <b>${escapeHtml(game.chatName)}</b> is starting!`,
        { message_effect_id: EFFECTS.thumbsUp },
      );
      if (sent) reachable.push(p);
      else failed.push(p);
    }

    for (const p of failed) {
      await db.update(players).set({ active: false }).where(eq(players.id, p.id)).run();
      await releaseUser(p.userId);
    }

    if (reachable.length < MIN_PLAYERS) {
      const names = failed.map((p) => p.firstName).join(', ');
      const reason = failed.length
        ? `Game cancelled. Not enough players because I couldn't reach: <b>${escapeHtml(names)}</b>.`
        : `Not enough players. Need at least ${MIN_PLAYERS}. Game cancelled.`;
      await casPhase(game.gameId, STATES.JOINING, game.phaseToken, { state: STATES.ENDED });
      await unpinMessage(game.chatId, game.joinMessageId);
      await releaseGameUsers(game.gameId);
      await releaseChat(game.chatId);
      await sendHtml(game.chatId, reason);
      return { cancelled: true };
    }

    const started = await casPhase(game.gameId, STATES.JOINING, game.phaseToken, {
      state: STATES.ANSWERING,
      currentRound: 1,
    });
    if (!started) return { skipped: true };

    await unpinMessage(game.chatId, game.joinMessageId);
    const boot = failed.length
      ? `\n\n<i>Booted ${escapeHtml(failed.map((p) => p.firstName).join(', '))} because I couldn't reach them.</i>`
      : '';
    await sendHtml(
      game.chatId,
      `Join phase closed. <b>${reachable.length} players</b> locked in.${boot}\nRound 1 coming right up.`,
    );
    await beginRound(started.gameId);
    return { started: true };
  });
  return lock.ran ? lock.value : { skipped: true, locked: true };
}

async function beginRound(gameId) {
  const game = await getGameById(gameId);
  if (!game || game.state === STATES.ENDED) return;

  const roster = await listActivePlayers(gameId);
  if (roster.length < MIN_PLAYERS) {
    await endGame({ chatId: game.chatId, reason: 'Not enough players left. Game ended.' });
    return;
  }

  const question = await pickQuestion(usedIds(game, 'usedQuestionIds'));
  const imposter = pickImposter(roster, usedIds(game, 'usedImposterIds'));
  const usedQ = [...usedIds(game, 'usedQuestionIds'), question.id];
  const usedI = [...usedIds(game, 'usedImposterIds'), imposter.userId];
  const phaseEndsAt = clock.now() + ANSWER_DURATION;
  const nextRoundNumber = game.state === STATES.BETWEEN_ROUNDS
    ? game.currentRound + 1
    : (game.currentRound || 1);

  const updated = await casPhase(gameId, game.state, game.phaseToken, {
    state: STATES.ANSWERING,
    currentRound: nextRoundNumber,
    questionId: question.id,
    question: question.question,
    imposterQuestion: question.imposterQuestion,
    imposterId: imposter.userId,
    usedQuestionIds: usedQ,
    usedImposterIds: usedI,
    phaseEndsAt,
  });
  if (!updated) return;

  await sendHtml(
    game.chatId,
    `<b>Round ${updated.currentRound} of ${updated.rounds}</b>\n\nQuestions are private in this group. Open my DM to answer. You have <b>${ANSWER_DURATION} seconds</b>.`,
  );

  const delivered = await deliverRoundQuestions(updated, question);
  if (!delivered) return;

  await tasks.enqueue('endAnswer', {
    gameId,
    token: updated.phaseToken,
    round: updated.currentRound,
    endsAt: phaseEndsAt,
  }, { delay: ANSWER_DURATION });
}

async function dmAnswerUrl() {
  const me = await getMe();
  return `https://t.me/${me.username}`;
}

async function sendQuestion(player, game, question, isImposter) {
  const q = isImposter ? question.imposterQuestion : question.question;
  const dmUrl = await dmAnswerUrl();
  return sendEphemeralRich(game.chatId, player.userId, [
    heading([richEmoji('pencil'), ` Round ${game.currentRound}`], 3),
    expandableQuote([paragraph(q)], 'Your question'),
    paragraph([richEmoji('hourglass'), ' Open my DM to type your answer. Clock\'s ticking.']),
    buttons([urlButton([richEmoji('chat'), ' Answer in DM'], dmUrl, 'primary')]),
  ], {
    fallback_text: `<b>Round ${game.currentRound}</b>\n\n<blockquote>${escapeHtml(q)}</blockquote>\nOpen my DM to type your answer: ${dmUrl}`,
    fallback_reply_markup: inlineKeyboard([[{
      text: 'Answer in DM',
      url: dmUrl,
      style: 'primary',
      icon_custom_emoji_id: iconId('chat'),
    }]]),
    message_effect_id: EFFECTS.party,
  });
}

async function dropPlayer(player) {
  await db.update(players).set({ active: false }).where(eq(players.id, player.id)).run();
  await releaseUser(player.userId);
}

async function deliverRoundQuestions(game, question) {
  let roster = await listActivePlayers(game.gameId);
  let imposterId = game.imposterId;
  let usedI = usedIds(game, 'usedImposterIds');

  for (let attempt = 0; attempt < 8; attempt++) {
    const failed = [];
    for (const player of roster) {
      const sent = await sendQuestion(player, game, question, player.userId === imposterId);
      if (!sent) failed.push(player);
    }
    if (!failed.length) return true;

    for (const p of failed) await dropPlayer(p);

    const names = failed.map((p) => p.firstName).join(', ');
    await sendHtml(
      game.chatId,
      `<i>Dropped ${escapeHtml(names)} because I couldn't deliver their question.</i>`,
    );

    roster = await listActivePlayers(game.gameId);
    if (roster.length < MIN_PLAYERS) {
      await endGame({
        chatId: game.chatId,
        reason: `Not enough players left after I couldn't reach: <b>${escapeHtml(names)}</b>. Game ended.`,
      });
      return false;
    }

    const imposterDropped = failed.some((p) => p.userId === imposterId);
    if (!imposterDropped) return true;

    const nextImposter = pickImposter(roster, usedI);
    imposterId = nextImposter.userId;
    usedI = [...usedI, imposterId];
    await touchGame(game.gameId, { imposterId, usedImposterIds: usedI });
    game = { ...game, imposterId, usedImposterIds: usedI };
  }
  return true;
}

export async function submitAnswer({ userId, text }) {
  const game = await getActiveGameByUser(userId);
  if (!game) return { ok: false, error: 'none' };
  if (game.state !== STATES.ANSWERING) return { ok: false, error: 'phase', game };
  const player = await getPlayer(game.gameId, userId);
  if (!player?.active) return { ok: false, error: 'not_in' };

  const trimmed = String(text || '').trim();
  if (!trimmed) return { ok: false, error: 'empty' };
  if (trimmed.length > ANSWER_MAX_CHARS) return { ok: false, error: 'too_long', max: ANSWER_MAX_CHARS };

  const existing = await getAnswer(game.gameId, game.currentRound, userId);
  if (existing) return { ok: false, error: 'already' };

  try {
    await db.insert(answers).values({
      gameId: game.gameId,
      round: game.currentRound,
      userId,
      text: trimmed,
      createdAt: clock.now(),
    }).run();
  } catch {
    return { ok: false, error: 'already' };
  }

  await sendHtml(
    game.chatId,
    `${htmlEmoji('ok')} ${mention(player.firstName, player.userId)} submitted their answer.`,
  );

  await maybeFinishAnswers(game.gameId);
  return { ok: true, game };
}

export async function maybeFinishAnswers(gameId) {
  const game = await getGameById(gameId);
  if (!game || game.state !== STATES.ANSWERING) return false;
  const roster = await listActivePlayers(gameId);
  const submitted = await listAnswers(gameId, game.currentRound);
  const answered = new Set(submitted.map((a) => a.userId));
  const pending = roster.filter((p) => !answered.has(p.userId));
  if (pending.length > 0) return false;
  await tasks.enqueue('endAnswer', {
    gameId,
    token: game.phaseToken,
    round: game.currentRound,
    endsAt: game.phaseEndsAt,
    early: true,
  });
  return true;
}

export async function endAnswer(input) {
  const lock = await withLock(`lock:answer:${input.gameId}:${input.token}:${input.round}`, 30, async () => {
    const game = await getGameById(input.gameId);
    if (!game || game.state !== STATES.ANSWERING) return { skipped: true };
    if (game.phaseToken !== input.token || game.currentRound !== input.round) return { skipped: true };

    const now = clock.now();
    if (!input.early && now < game.phaseEndsAt) {
      await tasks.enqueue('endAnswer', {
        gameId: game.gameId,
        token: game.phaseToken,
        round: game.currentRound,
        endsAt: game.phaseEndsAt,
      }, { delay: Math.max(1, game.phaseEndsAt - now) });
      return { deferred: true };
    }

    const phaseEndsAt = now + VOTE_DURATION;
    const moved = await casPhase(game.gameId, STATES.ANSWERING, game.phaseToken, {
      state: STATES.VOTING,
      phaseEndsAt,
    });
    if (!moved) return { skipped: true };

    const roster = await listActivePlayers(game.gameId);
    const submitted = await listAnswers(game.gameId, game.currentRound);
    const byUser = new Map(submitted.map((a) => [a.userId, a.text]));
    const rows = [[
      cell('Player', { header: true }),
      cell('Answer', { header: true }),
    ]];
    const voters = [];
    for (const p of roster) {
      const ans = byUser.get(p.userId);
      rows.push([
        cell(p.firstName),
        cell(ans || 'No answer submitted.'),
      ]);
      if (ans) voters.push(p);
    }

    await sendRich(game.chatId, [
      heading([richEmoji('news'), ` Round ${game.currentRound} answers`], 2),
      paragraph([spoiler('Crew question: '), game.question]),
      table(rows, 'Answers'),
      footer('Vote privately in this group. You have 90 seconds.'),
    ], {
      fallback_text: `<b>The question was</b>\n<blockquote>${escapeHtml(game.question)}</blockquote>\nAnswers are in.`,
    });

    const votePayload = (targetId) => `vote:${game.gameId}:${game.currentRound}:${targetId}`;
    const chunk = (list, size) => {
      const rows = [];
      for (let i = 0; i < list.length; i += size) rows.push(list.slice(i, i + size));
      return rows;
    };

    for (const voter of voters) {
      const choices = roster.filter((p) => p.userId !== voter.userId);
      const choiceRows = chunk(choices, 8);
      const kb = choiceRows.map((row) => row.map((p) =>
        inlineButton(p.firstName, votePayload(p.userId), { style: 'primary' }),
      ));
      await sendEphemeralRich(game.chatId, voter.userId, [
        heading([richEmoji('alert'), " Who's the imposter?"], 3),
        paragraph('Pick wisely.'),
        ...choiceRows.map((row) => buttons(row.map((p) =>
          callbackButton(p.firstName, votePayload(p.userId), 'primary'),
        ))),
      ], {
        fallback_text: "<b>Who's the imposter?</b>\n\nPick wisely.",
        fallback_reply_markup: inlineKeyboard(kb),
      });
    }

    await tasks.enqueue('endVote', {
      gameId: game.gameId,
      token: moved.phaseToken,
      round: game.currentRound,
      endsAt: phaseEndsAt,
    }, { delay: VOTE_DURATION });
    return { voting: true };
  });
  return lock.ran ? lock.value : { skipped: true, locked: true };
}

export async function castVote({ gameId, voterId, targetId, round }) {
  const game = await getGameById(gameId);
  if (!game) return { ok: false, error: 'missing' };
  if (game.state !== STATES.VOTING) return { ok: false, error: 'phase' };
  if (round == null || Number(round) !== Number(game.currentRound)) {
    return { ok: false, error: 'stale' };
  }
  if (voterId === targetId) return { ok: false, error: 'self' };

  const voter = await getPlayer(gameId, voterId);
  const target = await getPlayer(gameId, targetId);
  if (!voter?.active) return { ok: false, error: 'not_in' };
  if (!target?.active) return { ok: false, error: 'invalid_target' };

  const answered = await getAnswer(gameId, game.currentRound, voterId);
  if (!answered) return { ok: false, error: 'no_answer' };

  const existing = await db.select().from(votes)
    .where(and(eq(votes.gameId, gameId), eq(votes.round, game.currentRound), eq(votes.voterId, voterId)))
    .get();
  if (existing) return { ok: false, error: 'already' };

  try {
    await db.insert(votes).values({
      gameId,
      round: game.currentRound,
      voterId,
      targetId,
      createdAt: clock.now(),
    }).run();
  } catch {
    return { ok: false, error: 'already' };
  }

  await sendHtml(game.chatId, `${mention(voter.firstName, voter.userId)} cast their vote.`);
  await maybeFinishVotes(gameId);
  return { ok: true, target };
}

export async function maybeFinishVotes(gameId) {
  const game = await getGameById(gameId);
  if (!game || game.state !== STATES.VOTING) return false;
  const submitted = await listAnswers(gameId, game.currentRound);
  const roster = await listActivePlayers(gameId);
  const activeIds = new Set(roster.map((p) => p.userId));
  const eligible = submitted.filter((a) => activeIds.has(a.userId));
  const cast = await listVotes(gameId, game.currentRound);
  const voted = new Set(cast.map((v) => v.voterId));
  if (eligible.some((a) => !voted.has(a.userId))) return false;
  await tasks.enqueue('endVote', {
    gameId,
    token: game.phaseToken,
    round: game.currentRound,
    endsAt: game.phaseEndsAt,
    early: true,
  });
  return true;
}

export async function endVote(input) {
  const lock = await withLock(`lock:vote:${input.gameId}:${input.token}:${input.round}`, 30, async () => {
    const game = await getGameById(input.gameId);
    if (!game || game.state !== STATES.VOTING) return { skipped: true };
    if (game.phaseToken !== input.token || game.currentRound !== input.round) return { skipped: true };

    const now = clock.now();
    if (!input.early && now < game.phaseEndsAt) {
      await tasks.enqueue('endVote', {
        gameId: game.gameId,
        token: game.phaseToken,
        round: game.currentRound,
        endsAt: game.phaseEndsAt,
      }, { delay: Math.max(1, game.phaseEndsAt - now) });
      return { deferred: true };
    }

    const markKey = `posted:vote:${input.gameId}:${input.round}`;
    const first = await markOnce(markKey, 7200);
    if (!first) return { skipped: true, duplicate: true };

    try {
      const roster = await listActivePlayers(game.gameId);
      const cast = await listVotes(game.gameId, game.currentRound);
      const tally = {};
      for (const v of cast) tally[v.targetId] = (tally[v.targetId] || 0) + 1;

      let caught = false;
      const counts = Object.values(tally);
      if (counts.length) {
        const top = Math.max(...counts);
        const leaders = Object.keys(tally).filter((id) => tally[id] === top).map(Number);
        caught = leaders.length === 1 && leaders[0] === game.imposterId;
      }

      const existingResult = await db.select().from(roundResults)
        .where(and(eq(roundResults.gameId, game.gameId), eq(roundResults.round, game.currentRound)))
        .get();
      if (existingResult) {
        caught = Boolean(existingResult.caught);
      } else {
        try {
          await db.insert(roundResults).values({
            gameId: game.gameId,
            round: game.currentRound,
            imposterId: game.imposterId,
            caught,
            voteTally: tally,
          }).run();
        } catch (err) {
          const again = await db.select().from(roundResults)
            .where(and(eq(roundResults.gameId, game.gameId), eq(roundResults.round, game.currentRound)))
            .get();
          if (!again) throw err;
          caught = Boolean(again.caught);
        }
      }

      const imposter = await getPlayer(game.gameId, game.imposterId);
      const tallyRows = [[
        cell('Player', { header: true }),
        cell('Votes', { header: true, align: 'right' }),
      ]];
      for (const p of roster) {
        tallyRows.push([cell(p.firstName), cell(String(tally[p.userId] || 0), { align: 'right' })]);
      }

      const verdict = caught
        ? 'Caught. The players sniffed out the imposter.'
        : 'Wrong. The imposter got away.';

      await sendRich(game.chatId, [
        heading([richEmoji(caught ? 'trophy' : 'skull'), ` Round ${game.currentRound} — Results`], 2),
        table(tallyRows, 'Vote tally'),
        paragraph([richEmoji('crown'), ' The imposter was ', spoiler(imposter?.firstName || 'Unknown')]),
        expandableQuote([paragraph(game.imposterQuestion || '')], 'Imposter question'),
        paragraph(verdict),
      ], {
        fallback_text: `<b>Round ${game.currentRound} — Results</b>\n${verdict}`,
      });

      const nextState = game.currentRound >= game.rounds ? STATES.ENDED : STATES.BETWEEN_ROUNDS;
      const moved = await casPhase(game.gameId, STATES.VOTING, game.phaseToken, {
        state: nextState,
        phaseEndsAt: now + BETWEEN_ROUNDS,
      });
      if (!moved) {
        const latest = await getGameById(game.gameId);
        if (!latest || latest.state === STATES.VOTING) await clearOnce(markKey);
        return { skipped: true };
      }

      for (const p of roster) {
        const votedCorrect = cast.some((v) => v.voterId === p.userId && v.targetId === game.imposterId);
        const delta = {
          points: 1 + (votedCorrect ? 2 : 0) + (p.userId === game.imposterId && !caught ? 3 : 0),
          roundsPlayed: 1,
          impostersCaught: votedCorrect ? 1 : 0,
          imposterWins: p.userId === game.imposterId && !caught ? 1 : 0,
        };
        await bumpScores(p.userId, game.chatId, p.firstName, delta);
      }

      if (nextState === STATES.ENDED) {
        await finishGame(moved);
      } else {
        await sendHtml(game.chatId, 'Next round in <b>5 seconds.</b>');
        await tasks.enqueue('nextRound', {
          gameId: game.gameId,
          token: moved.phaseToken,
        }, { delay: BETWEEN_ROUNDS });
      }
      return { caught, ended: nextState === STATES.ENDED };
    } catch (err) {
      const latest = await getGameById(input.gameId);
      if (!latest || latest.state === STATES.VOTING) await clearOnce(markKey);
      throw err;
    }
  });
  return lock.ran ? lock.value : { skipped: true, locked: true };
}

export async function nextRound(input) {
  const game = await getGameById(input.gameId);
  if (!game || game.state !== STATES.BETWEEN_ROUNDS) return { skipped: true };
  if (game.phaseToken !== input.token) return { skipped: true };
  await beginRound(game.gameId);
  return { ok: true };
}

async function finishGame(game) {
  const results = await db.select().from(roundResults).where(eq(roundResults.gameId, game.gameId)).all();
  const playerWins = results.filter((r) => r.caught).length;
  const imposterWins = results.length - playerWins;
  const rows = [[
    cell('Round', { header: true }),
    cell('Imposter', { header: true }),
    cell('Result', { header: true }),
  ]];
  for (const r of results.sort((a, b) => a.round - b.round)) {
    const imp = await getPlayer(game.gameId, r.imposterId);
    rows.push([
      cell(String(r.round)),
      cell(imp?.firstName || 'Unknown'),
      cell(r.caught ? 'Caught' : 'Got away'),
    ]);
  }
  const outcome = playerWins > imposterWins
    ? 'Players win. The group had eyes.'
    : imposterWins > playerWins
      ? 'Imposter wins. Masterclass in deception.'
      : 'A draw. Nobody wins.';

  await sendRich(game.chatId, [
    heading([richEmoji('trophy'), ' Game over'], 2),
    table(rows, 'Round by round'),
    table([
      [cell('Side', { header: true }), cell('Wins', { header: true, align: 'right' })],
      [cell('Players'), cell(String(playerWins), { align: 'right' })],
      [cell('Imposter'), cell(String(imposterWins), { align: 'right' })],
    ], 'Final score'),
    paragraph([richEmoji('crown'), ' ', outcome]),
  ], { fallback_text: `<b>Game over</b>\n${outcome}` });

  const roster = await listActivePlayers(game.gameId);
  for (const p of roster) {
    await bumpScores(p.userId, game.chatId, p.firstName, { gamesPlayed: 1 });
  }
  await unpinMessage(game.chatId, game.joinMessageId);
  await releaseGameUsers(game.gameId);
  await releaseChat(game.chatId);
}

export async function watchdog() {
  const { listOpenGames } = await import('./store.js');
  const open = await listOpenGames();
  const now = clock.now();
  for (const game of open) {
    if (game.state === STATES.JOINING && now >= (game.joinEndsAt || 0) + 8) {
      await tasks.enqueue('endJoin', {
        gameId: game.gameId,
        token: game.phaseToken,
        endsAt: game.joinEndsAt,
      });
    } else if (game.state === STATES.ANSWERING && now >= (game.phaseEndsAt || 0) + 8) {
      await tasks.enqueue('endAnswer', {
        gameId: game.gameId,
        token: game.phaseToken,
        round: game.currentRound,
        endsAt: game.phaseEndsAt,
      });
    } else if (game.state === STATES.VOTING && now >= (game.phaseEndsAt || 0) + 8) {
      await tasks.enqueue('endVote', {
        gameId: game.gameId,
        token: game.phaseToken,
        round: game.currentRound,
        endsAt: game.phaseEndsAt,
      });
    } else if (game.state === STATES.BETWEEN_ROUNDS && now >= (game.phaseEndsAt || 0) + 8) {
      await tasks.enqueue('nextRound', {
        gameId: game.gameId,
        token: game.phaseToken,
      });
    }
  }
}

export async function cleanupStale() {
  const { listOpenGames } = await import('./store.js');
  const { STALE_GAME_SECONDS } = await import('./config.js');
  const now = clock.now();
  const open = await listOpenGames();
  for (const game of open) {
    if (now - (game.updatedAt || game.createdAt) >= STALE_GAME_SECONDS) {
      await endGame({ chatId: game.chatId, reason: 'Game expired after sitting idle. Start a new one with /startgame.' });
    }
  }
}

export {
  getGameById, getActiveGameByChat, getActiveGameByUser, listActivePlayers,
};

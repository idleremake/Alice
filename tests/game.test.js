import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  resetMock, getQueuedTasks, findCalls, setChatMember, getApiCalls, blockDm, failApi,
  failEphemeralRichMessages, failEphemeralHtmlMessages, failEphemeralFor, BotApiError,
} from './mock-sdk.js';
import { clock } from '../tgcloud/lib/clock.js';
import { db } from './mock-sdk.js';
import { sudoUsers, games, answers, votes, roundResults, players } from '../tgcloud/schema.js';
import {
  createGame, joinGame, extendJoin, forceStart, endGame, endJoin, endAnswer, endVote,
  submitAnswer, castVote, nextRound, leaveGame, kickPlayer, getGameById, getActiveGameByChat,
  listActivePlayers,
} from '../tgcloud/lib/engine.js';
import { dispatchMessage } from '../tgcloud/lib/commands.js';
import handleCallback from '../tgcloud/handlers/callback_query.js';
import { ANSWER_MAX_CHARS, STATES } from '../tgcloud/lib/config.js';
import { seedStarterQuestions, pickQuestion, pickImposter } from '../tgcloud/lib/questions.js';
import { STARTER_QUESTIONS } from '../tgcloud/lib/questions-bank.js';
import { EMOJIS, richEmoji, htmlEmoji, iconId } from '../tgcloud/lib/emoji.js';

const CHAT = -1001;
const HOST = { id: 11, first_name: 'Host', username: 'host' };
const P2 = { id: 12, first_name: 'Bea' };
const P3 = { id: 13, first_name: 'Cy' };
const P4 = { id: 14, first_name: 'Dee' };
const STRANGER = { id: 99, first_name: 'No' };

let now = 1_700_000_000;

function freeze(t = now) {
  now = t;
  clock.now = () => now;
}

function groupMessage(user, text, extra = {}) {
  return {
    message_id: 1,
    chat: { id: CHAT, type: 'supergroup', title: 'Party' },
    from: user,
    text,
    date: now,
    ...extra,
  };
}

function dm(user, text) {
  return {
    message_id: 2,
    chat: { id: user.id, type: 'private' },
    from: user,
    text,
    date: now,
  };
}

async function lobby(rounds = 1) {
  const created = await createGame({
    chatId: CHAT,
    chatName: 'Party',
    hostId: HOST.id,
    rounds,
  });
  assert.equal(created.ok, true);
  return created.game;
}

async function fillLobby(game) {
  for (const user of [HOST, P2, P3]) {
    const joined = await joinGame({ gameId: game.gameId, user });
    assert.equal(joined.ok, true, `join ${user.first_name}`);
  }
}

async function startRound(game) {
  await forceStart({ chatId: CHAT });
  const latest = await getGameById(game.gameId);
  const result = await endJoin({
    gameId: game.gameId,
    token: latest.phaseToken,
    endsAt: latest.joinEndsAt,
    forced: true,
  });
  return result;
}

beforeEach(() => {
  resetMock();
  freeze(1_700_000_000);
});

describe('lobby and permissions', () => {
  it('creates a pinned joining game and rejects a second game in the same chat', async () => {
    const game = await lobby();
    assert.equal(game.state, STATES.JOINING);
    assert.ok(findCalls('pinChatMessage').length >= 1);
    const again = await createGame({
      chatId: CHAT, chatName: 'Party', hostId: HOST.id, rounds: 1,
    });
    assert.equal(again.ok, false);
  });

  it('lets the host extend additively and refuses a regular member', async () => {
    const game = await lobby();
    const original = game.joinEndsAt;
    await dispatchMessage(groupMessage(STRANGER, '/extend 20'));
    const afterDenied = await getGameById(game.gameId);
    assert.equal(afterDenied.joinEndsAt, original);

    await dispatchMessage(groupMessage(HOST, '/extend 20'));
    const extended = await getGameById(game.gameId);
    assert.equal(extended.joinEndsAt, original + 20);

    now += 10;
    await dispatchMessage(groupMessage(HOST, '/extend 15'));
    const again = await getGameById(game.gameId);
    assert.equal(again.joinEndsAt, original + 35);
  });

  it('lets a group admin forcestart and end, and unpins on endgame', async () => {
    const game = await lobby();
    setChatMember(CHAT, STRANGER.id, 'administrator');
    await fillLobby(game);
    await dispatchMessage(groupMessage(STRANGER, '/forcestart'));
    const tasks = getQueuedTasks().filter((t) => t.name === 'endJoin' && t.input.forced);
    assert.ok(tasks.length >= 1);

    await dispatchMessage(groupMessage(STRANGER, '/endgame'));
    const ended = await getGameById(game.gameId);
    assert.equal(ended.state, STATES.ENDED);
    assert.ok(findCalls('unpinChatMessage').length >= 1);
    assert.equal(await getActiveGameByChat(CHAT), null);
  });

  it('blocks joining two active games at once', async () => {
    const g1 = await lobby();
    await joinGame({ gameId: g1.gameId, user: P2 });
    const other = await createGame({
      chatId: -2002, chatName: 'Other', hostId: HOST.id, rounds: 1,
    });
    const blocked = await joinGame({ gameId: other.game.gameId, user: P2 });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error, 'other_game');
  });
});

describe('phase transitions', () => {
  it('moves joining → answering → voting → ended for a one-round game', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    const started = await startRound(game);
    assert.equal(started.started, true);

    let current = await getGameById(game.gameId);
    assert.equal(current.state, STATES.ANSWERING);
    assert.equal(current.currentRound, 1);
    assert.ok(current.imposterId);
    assert.ok(current.question);

    for (const user of [HOST, P2, P3]) {
      const ans = await submitAnswer({ userId: user.id, text: `${user.first_name} says hi` });
      assert.equal(ans.ok, true);
    }

    current = await getGameById(game.gameId);
    const early = getQueuedTasks().filter((t) => t.name === 'endAnswer' && t.input.early);
    assert.ok(early.length >= 1, 'answer phase should finish early');

    await endAnswer({
      gameId: game.gameId,
      token: current.phaseToken,
      round: 1,
      endsAt: current.phaseEndsAt,
      early: true,
    });
    current = await getGameById(game.gameId);
    assert.equal(current.state, STATES.VOTING);

    const target = current.imposterId === HOST.id ? P2.id : HOST.id;
    for (const user of [HOST, P2, P3]) {
      const voteFor = user.id === target ? current.imposterId : target;
      const voted = await castVote({
        gameId: game.gameId,
        voterId: user.id,
        targetId: user.id === voteFor ? current.imposterId : voteFor,
        round: 1,
      });
      assert.equal(voted.ok, true, `vote ${user.first_name} ${voted.error || ''}`);
    }

    current = await getGameById(game.gameId);
    await endVote({
      gameId: game.gameId,
      token: current.phaseToken,
      round: 1,
      endsAt: current.phaseEndsAt,
      early: true,
    });
    current = await getGameById(game.gameId);
    assert.equal(current.state, STATES.ENDED);
    assert.equal(await getActiveGameByChat(CHAT), null);
  });

  it('starts the next round after between_rounds', async () => {
    const game = await lobby(2);
    await fillLobby(game);
    await startRound(game);
    let current = await getGameById(game.gameId);
    for (const user of [HOST, P2, P3]) {
      await submitAnswer({ userId: user.id, text: 'answer' });
    }
    current = await getGameById(game.gameId);
    await endAnswer({
      gameId: game.gameId, token: current.phaseToken, round: 1, endsAt: current.phaseEndsAt, early: true,
    });
    current = await getGameById(game.gameId);
    const target = current.imposterId === HOST.id ? P2.id : HOST.id;
    for (const user of [HOST, P2, P3]) {
      await castVote({
        gameId: game.gameId,
        voterId: user.id,
        targetId: user.id === target ? P3.id : target,
        round: 1,
      });
    }
    current = await getGameById(game.gameId);
    await endVote({
      gameId: game.gameId, token: current.phaseToken, round: 1, endsAt: current.phaseEndsAt, early: true,
    });
    current = await getGameById(game.gameId);
    assert.equal(current.state, STATES.BETWEEN_ROUNDS);
    await nextRound({ gameId: game.gameId, token: current.phaseToken });
    current = await getGameById(game.gameId);
    assert.equal(current.state, STATES.ANSWERING);
    assert.equal(current.currentRound, 2);
  });
});

describe('stale tasks and idempotency', () => {
  it('ignores a stale join timer after the deadline was extended', async () => {
    const game = await lobby();
    await fillLobby(game);
    const originalEnds = game.joinEndsAt;
    await extendJoin({ chatId: CHAT, seconds: 30 });
    const result = await endJoin({
      gameId: game.gameId,
      token: game.phaseToken,
      endsAt: originalEnds,
    });
    assert.equal(result.deferred, true);
    const current = await getGameById(game.gameId);
    assert.equal(current.state, STATES.JOINING);
  });

  it('does not double-post vote results when endVote runs twice', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    await startRound(game);
    for (const user of [HOST, P2, P3]) {
      await submitAnswer({ userId: user.id, text: 'x' });
    }
    let current = await getGameById(game.gameId);
    await endAnswer({
      gameId: game.gameId, token: current.phaseToken, round: 1, early: true, endsAt: current.phaseEndsAt,
    });
    current = await getGameById(game.gameId);
    const token = current.phaseToken;
    const first = await endVote({
      gameId: game.gameId, token, round: 1, early: true, endsAt: current.phaseEndsAt,
    });
    const richBefore = findCalls('sendRichMessage').length;
    const second = await endVote({
      gameId: game.gameId, token, round: 1, early: true, endsAt: current.phaseEndsAt,
    });
    assert.equal(first.ended, true);
    assert.equal(second.skipped, true);
    assert.equal(findCalls('sendRichMessage').length, richBefore);
  });

  it('ignores an endAnswer task from a previous phase token', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    await startRound(game);
    const answering = await getGameById(game.gameId);
    for (const user of [HOST, P2, P3]) {
      await submitAnswer({ userId: user.id, text: 'x' });
    }
    await endAnswer({
      gameId: game.gameId, token: answering.phaseToken, round: 1, early: true, endsAt: answering.phaseEndsAt,
    });
    const stale = await endAnswer({
      gameId: game.gameId, token: answering.phaseToken, round: 1, early: true, endsAt: answering.phaseEndsAt,
    });
    assert.equal(stale.skipped, true);
    const current = await getGameById(game.gameId);
    assert.equal(current.state, STATES.VOTING);
  });
});

describe('answers and votes', () => {
  it('caps answers under 4096 characters', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    await startRound(game);
    const tooLong = 'a'.repeat(ANSWER_MAX_CHARS + 1);
    const rejected = await submitAnswer({ userId: HOST.id, text: tooLong });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error, 'too_long');
    const ok = await submitAnswer({ userId: HOST.id, text: 'a'.repeat(ANSWER_MAX_CHARS) });
    assert.equal(ok.ok, true);
    assert.ok(ANSWER_MAX_CHARS < 4096);
  });

  it('validates votes on the server', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    await startRound(game);
    await submitAnswer({ userId: HOST.id, text: 'host' });
    await submitAnswer({ userId: P2.id, text: 'bea' });
    let current = await getGameById(game.gameId);
    now = current.phaseEndsAt + 1;
    await endAnswer({
      gameId: game.gameId, token: current.phaseToken, round: 1, endsAt: current.phaseEndsAt,
    });
    current = await getGameById(game.gameId);
    assert.equal(current.state, STATES.VOTING);

    assert.equal((await castVote({ gameId: game.gameId, voterId: HOST.id, targetId: HOST.id, round: 1 })).error, 'self');
    assert.equal((await castVote({ gameId: game.gameId, voterId: P3.id, targetId: HOST.id, round: 1 })).error, 'no_answer');
    assert.equal((await castVote({ gameId: game.gameId, voterId: HOST.id, targetId: 555, round: 1 })).error, 'invalid_target');
    assert.equal((await castVote({ gameId: game.gameId, voterId: STRANGER.id, targetId: HOST.id, round: 1 })).error, 'not_in');

    const first = await castVote({ gameId: game.gameId, voterId: HOST.id, targetId: P2.id, round: 1 });
    assert.equal(first.ok, true);
    assert.equal((await castVote({ gameId: game.gameId, voterId: HOST.id, targetId: P3.id, round: 1 })).error, 'already');

    await handleCallback({
      id: 'cb1',
      from: P2,
      data: `vote:${game.gameId}:1:${HOST.id}`,
      message: { message_id: 9, chat: { id: P2.id } },
    });
    const stored = await db.select().from(votes).all();
    assert.equal(stored.length, 2);
  });
});

describe('no-repeat questions and imposters', () => {
  it('ships a fresh starter bank of 200 unique pairs', () => {
    assert.equal(STARTER_QUESTIONS.length, 200);
    const prompts = STARTER_QUESTIONS.flatMap((q) => [q.question, q.imposterQuestion]);
    assert.equal(new Set(prompts).size, prompts.length);
    const cats = new Set(STARTER_QUESTIONS.map((q) => q.category));
    for (const cat of ['jokes', 'quotes', 'people', 'trips', 'media', 'lore', 'receipts', 'stories']) {
      assert.ok(cats.has(cat), cat);
    }
    const loreish = /(this group|this chat|hangout|trip|group event|group photo|group chat)/i;
    const banned = /(always the last|replies to messages within|worst taste in music|orders the exact same|always late)/i;
    for (const prompt of prompts) {
      assert.match(prompt, loreish);
      assert.doesNotMatch(prompt, banned);
      assert.equal(prompt.includes('[person]'), false);
    }
  });

  it('does not reuse a question or imposter while unused ones remain', async () => {
    await seedStarterQuestions();
    const q1 = await pickQuestion([]);
    const q2 = await pickQuestion([q1.id]);
    assert.notEqual(q1.id, q2.id);

    const roster = [
      { userId: 1 }, { userId: 2 }, { userId: 3 },
    ];
    const seen = new Set();
    let used = [];
    for (let i = 0; i < 3; i++) {
      const pick = pickImposter(roster, used);
      assert.equal(seen.has(pick.userId), false);
      seen.add(pick.userId);
      used.push(pick.userId);
    }
  });

  it('records used questions and imposters across rounds', async () => {
    const game = await lobby(2);
    await fillLobby(game);
    await startRound(game);
    const r1 = await getGameById(game.gameId);
    const q1 = r1.questionId;
    const i1 = r1.imposterId;
    for (const user of [HOST, P2, P3]) await submitAnswer({ userId: user.id, text: 'a' });
    let current = await getGameById(game.gameId);
    await endAnswer({
      gameId: game.gameId, token: current.phaseToken, round: 1, early: true, endsAt: current.phaseEndsAt,
    });
    current = await getGameById(game.gameId);
    const target = current.imposterId === HOST.id ? P2.id : HOST.id;
    for (const user of [HOST, P2, P3]) {
      await castVote({
        gameId: game.gameId, voterId: user.id, targetId: user.id === target ? P3.id : target, round: 1,
      });
    }
    current = await getGameById(game.gameId);
    await endVote({
      gameId: game.gameId, token: current.phaseToken, round: 1, early: true, endsAt: current.phaseEndsAt,
    });
    current = await getGameById(game.gameId);
    await nextRound({ gameId: game.gameId, token: current.phaseToken });
    const r2 = await getGameById(game.gameId);
    assert.notEqual(r2.questionId, q1);
    assert.notEqual(r2.imposterId, i1);
    assert.deepEqual(r2.usedQuestionIds, [q1, r2.questionId]);
  });
});

describe('commands', () => {
  it('handles /start join, /leave, /mystatus, /leaderboard, and sudo questions', async () => {
    const game = await lobby();
    await dispatchMessage(dm(P2, `/start join_${game.gameId}`));
    await dispatchMessage(dm(P3, `/start join_${game.gameId}`));
    await dispatchMessage(dm(HOST, `/start join_${game.gameId}`));

    await dispatchMessage(groupMessage(P2, '/mystatus'));
    const ephemeral = getApiCalls().filter((c) => c.params?.ephemeral_message_parameters);
    assert.ok(ephemeral.length >= 1);

    await dispatchMessage(groupMessage(P2, '/leave'));
    const left = await getActiveGameByUserSafe(P2.id);
    assert.equal(left, null);

    await db.insert(sudoUsers).values({ userId: HOST.id, addedAt: now }).run();
    await dispatchMessage(groupMessage(HOST, '/addquestion food | Best snack? | Worst snack?'));
    await dispatchMessage(groupMessage(STRANGER, '/addquestion x | y | z'));
    await dispatchMessage(groupMessage(HOST, '/listquestions food'));
    await dispatchMessage(groupMessage(HOST, '/leaderboard'));
    await dispatchMessage(groupMessage(HOST, '/leaderboard global'));
    await dispatchMessage(dm(HOST, '/help'));
    await dispatchMessage(dm(HOST, '/start'));
  });

  it('sends /start rich buttons without a duplicate reply_markup keyboard', async () => {
    await dispatchMessage(dm(HOST, '/start'));
    const rich = findCalls('sendRichMessage').find((c) =>
      (c.params?.rich_message?.blocks || []).some((b) => b.type === 'buttons'),
    );
    assert.ok(rich, 'expected a rich /start message with buttons');
    assert.equal(rich.params.reply_markup, undefined);
    assert.equal(rich.params.fallback_reply_markup, undefined);
    const buttonBlock = rich.params.rich_message.blocks.find((b) => b.type === 'buttons');
    assert.equal(buttonBlock.buttons[0].callback_data, 'show_help');
    assert.equal(buttonBlock.buttons[1].text[1], ' Any Issues?');
  });

  it('keeps /start buttons on the HTML fallback when sendRichMessage fails', async () => {
    failApi('sendRichMessage', {
      times: 1,
      error: new BotApiError('rich messages unavailable', { code: 400, method: 'sendRichMessage' }),
    });
    await dispatchMessage(dm(HOST, '/start'));
    const html = findCalls('sendMessage').find((c) =>
      String(c.params?.text || '').includes("I'm <b>Alice</b>"),
    );
    assert.ok(html, 'expected HTML fallback for /start');
    assert.ok(html.params.reply_markup?.inline_keyboard);
    assert.equal(html.params.reply_markup.inline_keyboard[0][0].callback_data, 'show_help');
    assert.equal(html.params.reply_markup.inline_keyboard[0][1].text, 'Any Issues?');
  });
});

async function getActiveGameByUserSafe(userId) {
  const { getActiveGameByUser } = await import('../tgcloud/lib/store.js');
  return getActiveGameByUser(userId);
}

async function fillLobbyUsers(game, users) {
  for (const user of users) {
    const joined = await joinGame({ gameId: game.gameId, user });
    assert.equal(joined.ok, true, `join ${user.first_name}`);
  }
}

async function startVoting(game, users) {
  await startRound(game);
  for (const user of users) {
    const ans = await submitAnswer({ userId: user.id, text: `${user.first_name} answer` });
    assert.equal(ans.ok, true, `answer ${user.first_name}`);
  }
  const current = await getGameById(game.gameId);
  await endAnswer({
    gameId: game.gameId,
    token: current.phaseToken,
    round: current.currentRound,
    endsAt: current.phaseEndsAt,
    early: true,
  });
  return getGameById(game.gameId);
}

function richVoteButtons(call) {
  const blocks = call.params?.rich_message?.blocks || [];
  return blocks.filter((b) => b.type === 'buttons');
}

function isVotePromptText(call) {
  const blocks = call.params?.rich_message?.blocks || [];
  if (blocks.some((b) => String(b.text || '').includes("Who's the imposter"))) return true;
  return String(call.params?.text || '').includes("Who's the imposter");
}

function ephemeralVoteRichCalls(users) {
  return findCalls('sendRichMessage').filter((c) =>
    c.params.chat_id === CHAT
    && c.params.ephemeral_message_parameters
    && isVotePromptText(c)
    && users.some((u) => u.id === c.params.ephemeral_message_parameters.receiver_user_id),
  );
}

function dmVoteCalls(users) {
  return getApiCalls().filter((c) =>
    (c.method === 'sendRichMessage' || c.method === 'sendMessage')
    && users.some((u) => u.id === c.params.chat_id)
    && isVotePromptText(c),
  );
}

function keyboardVotePayloads(markup) {
  return (markup?.inline_keyboard || []).flatMap((row) => row.map((b) => b.callback_data));
}

describe('bug fixes', () => {
  it('retries endVote after a posting failure instead of locking the round', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    const voting = await startVoting(game, [HOST, P2, P3]);
    assert.equal(voting.state, STATES.VOTING);

    const deferred = await endVote({
      gameId: game.gameId,
      token: voting.phaseToken,
      round: 1,
      endsAt: voting.phaseEndsAt,
    });
    assert.equal(deferred.deferred, true);
    assert.equal((await getGameById(game.gameId)).state, STATES.VOTING);

    failApi('sendRichMessage', { times: 1, error: new Error('post failed') });
    await assert.rejects(() => endVote({
      gameId: game.gameId,
      token: voting.phaseToken,
      round: 1,
      endsAt: voting.phaseEndsAt,
      early: true,
    }));
    assert.equal((await getGameById(game.gameId)).state, STATES.VOTING);

    const retry = await endVote({
      gameId: game.gameId,
      token: voting.phaseToken,
      round: 1,
      endsAt: voting.phaseEndsAt,
      early: true,
    });
    assert.equal(retry.ended, true);
    assert.equal((await getGameById(game.gameId)).state, STATES.ENDED);
  });

  it('rejects vote buttons from a previous round', async () => {
    const game = await lobby(2);
    await fillLobby(game);
    let current = await startVoting(game, [HOST, P2, P3]);
    const target = current.imposterId === HOST.id ? P2.id : HOST.id;
    for (const user of [HOST, P2, P3]) {
      await castVote({
        gameId: game.gameId,
        voterId: user.id,
        targetId: user.id === target ? P3.id : target,
        round: 1,
      });
    }
    current = await getGameById(game.gameId);
    await endVote({
      gameId: game.gameId, token: current.phaseToken, round: 1, early: true, endsAt: current.phaseEndsAt,
    });
    current = await getGameById(game.gameId);
    await nextRound({ gameId: game.gameId, token: current.phaseToken });
    for (const user of [HOST, P2, P3]) {
      await submitAnswer({ userId: user.id, text: 'round two' });
    }
    current = await getGameById(game.gameId);
    await endAnswer({
      gameId: game.gameId,
      token: current.phaseToken,
      round: 2,
      endsAt: current.phaseEndsAt,
      early: true,
    });
    current = await getGameById(game.gameId);
    assert.equal(current.currentRound, 2);
    assert.equal(current.state, STATES.VOTING);

    const stale = await castVote({
      gameId: game.gameId, voterId: HOST.id, targetId: P2.id, round: 1,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.error, 'stale');

    await handleCallback({
      id: 'cb-old',
      from: HOST,
      data: `vote:${game.gameId}:1:${P2.id}`,
      message: { message_id: 11, chat: { id: HOST.id } },
    });
    await handleCallback({
      id: 'cb-legacy',
      from: P2,
      data: `vote:${game.gameId}:${HOST.id}`,
      message: { message_id: 12, chat: { id: P2.id } },
    });
    const stored = await db.select().from(votes).all();
    assert.equal(stored.filter((v) => v.round === 2).length, 0);

    const fresh = await castVote({
      gameId: game.gameId, voterId: HOST.id, targetId: P2.id, round: 2,
    });
    assert.equal(fresh.ok, true);
  });

  it('ends the game when a mid-round leave drops the roster below 3', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    await startRound(game);
    const left = await leaveGame({ userId: P3.id, chatId: CHAT });
    assert.equal(left.ok, true);
    const current = await getGameById(game.gameId);
    assert.equal(current.state, STATES.ENDED);
    assert.ok(findCalls('unpinChatMessage').length >= 1);
    assert.equal(await getActiveGameByChat(CHAT), null);
    const texts = findCalls('sendMessage').map((c) => c.params.text).join('\n');
    assert.match(texts, /Not enough players left/);
  });

  it('cancels the round without an imposter win when the imposter leaves or is kicked', async () => {
    const extra = { id: 15, first_name: 'Eve' };
    const game = await lobby(2);
    await fillLobbyUsers(game, [HOST, P2, P3, P4, extra]);
    await startRound(game);
    let current = await getGameById(game.gameId);
    const imposterId = current.imposterId;
    const left = await leaveGame({ userId: imposterId, chatId: CHAT });
    assert.equal(left.roundAborted, true);
    current = await getGameById(game.gameId);
    assert.equal(current.state, STATES.BETWEEN_ROUNDS);
    const results = await db.select().from(roundResults).all();
    assert.equal(results.length, 1);
    assert.equal(results[0].caught, true);
    const texts = findCalls('sendMessage').map((c) => c.params.text).join('\n');
    assert.match(texts, /imposter and left/);
    assert.equal((await listActivePlayers(game.gameId)).length, 4);

    await nextRound({ gameId: game.gameId, token: current.phaseToken });
    current = await getGameById(game.gameId);
    assert.equal(current.state, STATES.ANSWERING);
    assert.equal(current.currentRound, 2);
    const kicked = await kickPlayer({
      chatId: CHAT,
      actorId: HOST.id,
      targetId: current.imposterId,
      canManage: true,
    });
    assert.equal(kicked.roundAborted, true);
    current = await getGameById(game.gameId);
    assert.equal(current.state, STATES.ENDED);
    const after = await db.select().from(roundResults).all();
    assert.equal(after.length, 2);
    assert.equal(after.every((r) => r.caught), true);
  });

  it('sends each vote prompt as an ephemeral group message, not a player DM', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    await startVoting(game, [HOST, P2, P3]);

    const voteCalls = ephemeralVoteRichCalls([HOST, P2, P3]);
    assert.equal(voteCalls.length, 3);
    const receivers = voteCalls.map((c) => c.params.ephemeral_message_parameters.receiver_user_id).sort();
    assert.deepEqual(receivers, [HOST.id, P2.id, P3.id].sort());
    for (const call of voteCalls) {
      assert.equal(call.params.chat_id, CHAT);
      assert.equal(call.params.reply_markup, undefined);
      const labels = richVoteButtons(call).flatMap((row) => row.buttons.map((b) => b.callback_data));
      assert.ok(labels.every((data) => data.startsWith(`vote:${game.gameId}:1:`)));
    }
    assert.equal(dmVoteCalls([HOST, P2, P3]).length, 0);
  });

  it('falls back to ephemeral HTML vote prompts when sendRichMessage fails', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    failEphemeralRichMessages();
    await startVoting(game, [HOST, P2, P3]);

    assert.equal(ephemeralVoteRichCalls([HOST, P2, P3]).length, 3);
    const htmlVotes = findCalls('sendMessage').filter((c) =>
      c.params.chat_id === CHAT
      && c.params.ephemeral_message_parameters
      && isVotePromptText(c),
    );
    assert.equal(htmlVotes.length, 3);
    for (const call of htmlVotes) {
      assert.equal(call.params.chat_id, CHAT);
      assert.ok([HOST.id, P2.id, P3.id].includes(call.params.ephemeral_message_parameters.receiver_user_id));
      const labels = keyboardVotePayloads(call.params.reply_markup);
      assert.equal(labels.length, 2);
      assert.ok(labels.every((data) => data.startsWith(`vote:${game.gameId}:1:`)));
    }
    assert.equal(dmVoteCalls([HOST, P2, P3]).length, 0);
  });

  it('falls back to a DM vote prompt only after ephemeral HTML send also fails', async () => {
    const extras = Array.from({ length: 7 }, (_, i) => ({
      id: 21 + i,
      first_name: `P${21 + i}`,
    }));
    const users = [HOST, P2, P3, ...extras];
    const game = await lobby(1);
    await fillLobbyUsers(game, users);
    failEphemeralRichMessages();
    failEphemeralHtmlMessages();
    await startVoting(game, users);

    const htmlVotes = findCalls('sendMessage').filter((c) =>
      c.params.ephemeral_message_parameters && isVotePromptText(c),
    );
    assert.equal(htmlVotes.length, users.length);
    const dmVotes = dmVoteCalls(users);
    assert.equal(dmVotes.length, users.length);
    for (const call of dmVotes) {
      assert.equal(call.method, 'sendRichMessage');
      assert.equal(call.params.ephemeral_message_parameters, undefined);
      const rows = richVoteButtons(call);
      assert.ok(rows.length >= 2, 'expected more than one DM vote button row');
      assert.ok(rows.every((row) => row.buttons.length <= 8));
      const labels = rows.flatMap((row) => row.buttons.map((b) => b.callback_data));
      assert.equal(labels.length, 9);
      assert.ok(labels.every((data) => data.startsWith(`vote:${game.gameId}:1:`)));
    }
  });

  it('confirms a vote from an ephemeral group button without sending a DM', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    await startVoting(game, [HOST, P2, P3]);
    const before = findCalls('sendMessage').filter((c) => c.params.chat_id === HOST.id).length;

    await handleCallback({
      id: 'cb-eph',
      from: HOST,
      data: `vote:${game.gameId}:1:${P2.id}`,
      message: {
        message_id: 0,
        ephemeral_message_id: 77,
        chat: { id: CHAT, type: 'supergroup' },
      },
    });

    const stored = await db.select().from(votes).all();
    assert.equal(stored.length, 1);
    assert.equal(stored[0].voterId, HOST.id);
    assert.equal(stored[0].targetId, P2.id);
    const edits = findCalls('editEphemeralMessageText');
    assert.equal(edits.length, 1);
    assert.equal(edits[0].params.chat_id, CHAT);
    assert.equal(edits[0].params.receiver_user_id, HOST.id);
    assert.equal(edits[0].params.ephemeral_message_id, 77);
    assert.equal(findCalls('sendMessage').filter((c) => c.params.chat_id === HOST.id).length, before);
  });

  it('splits rich vote buttons across rows of up to 8 for large groups', async () => {
    const extras = Array.from({ length: 7 }, (_, i) => ({
      id: 21 + i,
      first_name: `P${21 + i}`,
    }));
    const users = [HOST, P2, P3, ...extras];
    assert.equal(users.length, 10);
    const game = await lobby(1);
    await fillLobbyUsers(game, users);
    await startVoting(game, users);

    const voteCalls = ephemeralVoteRichCalls(users);
    assert.equal(voteCalls.length, 10);
    for (const call of voteCalls) {
      assert.equal(call.params.chat_id, CHAT);
      const rows = richVoteButtons(call);
      assert.ok(rows.length >= 2, 'expected more than one rich button row');
      const labels = rows.flatMap((row) => row.buttons.map((b) => b.callback_data));
      assert.equal(labels.length, 9);
      assert.ok(rows.every((row) => row.buttons.length <= 8));
      assert.ok(labels.every((data) => data.startsWith(`vote:${game.gameId}:1:`)));
    }
    assert.equal(dmVoteCalls(users).length, 0);
  });

  it('splits HTML fallback vote buttons across rows of up to 8 for large groups', async () => {
    const extras = Array.from({ length: 7 }, (_, i) => ({
      id: 21 + i,
      first_name: `P${21 + i}`,
    }));
    const users = [HOST, P2, P3, ...extras];
    const game = await lobby(1);
    await fillLobbyUsers(game, users);
    failEphemeralRichMessages();
    await startVoting(game, users);

    const htmlVotes = findCalls('sendMessage').filter((c) =>
      c.params.chat_id === CHAT
      && c.params.ephemeral_message_parameters
      && isVotePromptText(c),
    );
    assert.equal(htmlVotes.length, 10);
    for (const call of htmlVotes) {
      const rows = call.params.reply_markup?.inline_keyboard || [];
      assert.ok(rows.length >= 2, 'expected more than one HTML vote button row');
      assert.ok(rows.every((row) => row.length <= 8));
      const labels = keyboardVotePayloads(call.params.reply_markup);
      assert.equal(labels.length, 9);
      assert.ok(labels.every((data) => data.startsWith(`vote:${game.gameId}:1:`)));
    }
    assert.equal(dmVoteCalls(users).length, 0);
  });

  it('drops a player whose question delivery fails and re-picks the imposter when needed', async () => {
    const game = await lobby(1);
    await fillLobbyUsers(game, [HOST, P2, P3, P4]);
    const originalRandom = Math.random;
    Math.random = () => 0;
    try {
      failEphemeralFor(HOST.id);
      blockDm(HOST.id);
      await startRound(game);
    } finally {
      Math.random = originalRandom;
    }
    const current = await getGameById(game.gameId);
    assert.equal(current.state, STATES.ANSWERING);
    const roster = await listActivePlayers(game.gameId);
    assert.equal(roster.length, 3);
    assert.equal(roster.some((p) => p.userId === HOST.id), false);
    assert.notEqual(current.imposterId, HOST.id);
    assert.ok(roster.some((p) => p.userId === current.imposterId));
    const hostPlayer = await db.select().from(players).all();
    assert.equal(hostPlayer.find((p) => p.userId === HOST.id).active, false);
  });

  it('ends cleanly when a failed question delivery leaves fewer than 3 players', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    failEphemeralFor(P3.id);
    blockDm(P3.id);
    await startRound(game);
    const current = await getGameById(game.gameId);
    assert.equal(current.state, STATES.ENDED);
    assert.ok(findCalls('unpinChatMessage').length >= 1);
    assert.equal((await listActivePlayers(game.gameId)).length, 2);
  });

  it('handles duplicate /addsudo without throwing', async () => {
    await db.insert(sudoUsers).values({ userId: HOST.id, addedAt: now }).run();
    await dispatchMessage(groupMessage(HOST, '/addsudo 42'));
    await dispatchMessage(groupMessage(HOST, '/addsudo 42'));
    const rows = await db.select().from(sudoUsers).all();
    assert.equal(rows.filter((r) => r.userId === 42).length, 1);
    const texts = findCalls('sendMessage').map((c) => c.params.text);
    assert.ok(texts.some((t) => t.includes('Added sudo user 42')));
    assert.ok(texts.some((t) => t.includes('already sudo')));
  });

  it('does not increment the round twice when nextRound is retried', async () => {
    const game = await lobby(2);
    await fillLobby(game);
    let current = await startVoting(game, [HOST, P2, P3]);
    const target = current.imposterId === HOST.id ? P2.id : HOST.id;
    for (const user of [HOST, P2, P3]) {
      await castVote({
        gameId: game.gameId,
        voterId: user.id,
        targetId: user.id === target ? P3.id : target,
        round: 1,
      });
    }
    current = await getGameById(game.gameId);
    await endVote({
      gameId: game.gameId, token: current.phaseToken, round: 1, early: true, endsAt: current.phaseEndsAt,
    });
    current = await getGameById(game.gameId);
    assert.equal(current.state, STATES.BETWEEN_ROUNDS);
    const token = current.phaseToken;
    const first = await nextRound({ gameId: game.gameId, token });
    const second = await nextRound({ gameId: game.gameId, token });
    current = await getGameById(game.gameId);
    assert.equal(first.ok, true);
    assert.equal(second.skipped, true);
    assert.equal(current.currentRound, 2);
    assert.equal(current.state, STATES.ANSWERING);

    const watchdogRetry = await nextRound({ gameId: game.gameId, token: current.phaseToken });
    assert.equal(watchdogRetry.skipped, true);
    assert.equal((await getGameById(game.gameId)).currentRound, 2);
  });
});

describe('AdaptivePixelEmoji custom emojis', () => {
  const IDS = new Set(Object.values(EMOJIS).map((e) => e.id));

  function collectCustomEmoji(node, out = []) {
    if (Array.isArray(node)) {
      for (const n of node) collectCustomEmoji(n, out);
    } else if (node && typeof node === 'object') {
      if (node.type === 'custom_emoji') out.push(node);
      for (const v of Object.values(node)) collectCustomEmoji(v, out);
    }
    return out;
  }

  function richCalls() {
    return findCalls('sendRichMessage');
  }

  function assertValidNodes(nodes, label) {
    assert.ok(nodes.length > 0, label + ': expected custom_emoji nodes');
    for (const n of nodes) {
      assert.equal(typeof n.custom_emoji_id, 'string');
      assert.ok(IDS.has(n.custom_emoji_id), label + ': unknown custom emoji id ' + n.custom_emoji_id);
      assert.equal(typeof n.alternative_text, 'string');
    }
  }

  it('exports the AdaptivePixelEmoji IDs and helpers', () => {
    assert.equal(EMOJIS.star.id, '5460980668378931880');
    assert.equal(iconId('bookmark'), '5237868881267153432');
    assert.deepEqual(richEmoji('trophy'), {
      type: 'custom_emoji',
      custom_emoji_id: '5312160339335347417',
      alternative_text: '🏆',
    });
    assert.equal(htmlEmoji('alert'), '<tg-emoji emoji-id="5258382581375723416">❗️</tg-emoji>');
  });

  it('/start rich buttons carry custom emojis with no duplicate outside reply_markup', async () => {
    await dispatchMessage(dm(HOST, '/start'));
    const rich = richCalls().find((c) =>
      (c.params?.rich_message?.blocks || []).some((b) => b.type === 'buttons'),
    );
    assert.ok(rich);
    assert.equal(rich.params.reply_markup, undefined);
    assert.equal(rich.params.fallback_reply_markup, undefined);
    const blocks = rich.params.rich_message.blocks;
    const headingBlock = blocks.find((b) => b.type === 'heading');
    assert.deepEqual(headingBlock.text[0], richEmoji('chat'));
    const btns = blocks.find((b) => b.type === 'buttons').buttons;
    assert.deepEqual(btns[0].text[0], richEmoji('bookmark'));
    assert.equal(btns[0].text[1], ' Help & Rules?');
    assert.deepEqual(btns[1].text[0], richEmoji('alert'));
    assert.equal(btns[1].text[1], ' Any Issues?');
    assert.equal(btns[0].icon_custom_emoji_id, undefined);
    assertValidNodes(collectCustomEmoji(blocks), '/start');
  });

  it('/start HTML fallback buttons carry icon_custom_emoji_id', async () => {
    failApi('sendRichMessage', {
      times: 1,
      error: new BotApiError('rich messages unavailable', { code: 400, method: 'sendRichMessage' }),
    });
    await dispatchMessage(dm(HOST, '/start'));
    const html = findCalls('sendMessage').find((c) =>
      String(c.params?.text || '').includes("I'm <b>Alice</b>"),
    );
    assert.ok(html);
    const row = html.params.reply_markup.inline_keyboard[0];
    assert.equal(row[0].icon_custom_emoji_id, iconId('bookmark'));
    assert.equal(row[1].icon_custom_emoji_id, iconId('alert'));
  });

  it('/help, /mystatus and /leaderboard rich messages use custom emojis', async () => {
    await dispatchMessage(dm(HOST, '/help'));
    const help = richCalls().at(-1);
    const helpNodes = collectCustomEmoji(help.params.rich_message.blocks);
    assertValidNodes(helpNodes, '/help');
    assert.ok(helpNodes.some((n) => n.custom_emoji_id === iconId('chat')));
    assert.ok(helpNodes.some((n) => n.custom_emoji_id === iconId('index')));

    const game = await lobby(1);
    await fillLobby(game);
    await dispatchMessage(groupMessage(P2, '/mystatus'));
    const status = richCalls().find((c) => c.params?.ephemeral_message_parameters
      && JSON.stringify(c.params.rich_message).includes('Your status'));
    assert.ok(status, 'expected rich /mystatus');
    assert.ok(collectCustomEmoji(status.params.rich_message.blocks)
      .some((n) => n.custom_emoji_id === iconId('bookmark')));

    await startRound(game);
    const latest = await getGameById(game.gameId);
    await endAnswer({ gameId: game.gameId, token: latest.phaseToken, round: latest.currentRound, early: false });
  });

  it('lobby, question, reveal, vote, results and game over rich messages use custom emojis', async () => {
    const game = await lobby(1);
    const lobbyCall = richCalls().find((c) =>
      JSON.stringify(c.params.rich_message).includes('A new game is starting'));
    assert.ok(lobbyCall);
    const lobbyNodes = collectCustomEmoji(lobbyCall.params.rich_message.blocks);
    assertValidNodes(lobbyNodes, 'lobby');
    for (const key of ['fire', 'hourglass', 'plus']) {
      assert.ok(lobbyNodes.some((n) => n.custom_emoji_id === iconId(key)), 'lobby missing ' + key);
    }
    assert.equal(lobbyCall.params.reply_markup.inline_keyboard[0][0].icon_custom_emoji_id, iconId('plus'));

    await fillLobby(game);
    await startRound(game);
    const question = richCalls().find((c) => c.params.chat_id === CHAT
      && c.params.ephemeral_message_parameters?.receiver_user_id === HOST.id
      && JSON.stringify(c.params.rich_message).includes("Clock's ticking"));
    assert.ok(question, 'expected ephemeral question');
    const qNodes = collectCustomEmoji(question.params.rich_message.blocks);
    assert.ok(qNodes.some((n) => n.custom_emoji_id === iconId('pencil')));
    assert.ok(qNodes.some((n) => n.custom_emoji_id === iconId('hourglass')));

    for (const user of [HOST, P2, P3]) {
      await submitAnswer({ userId: user.id, text: 'answer ' + user.id });
    }
    let latest = await getGameById(game.gameId);
    if (latest.state === STATES.ANSWERING) {
      now = latest.phaseEndsAt + 1;
      clock.now = () => now;
      await endAnswer({ gameId: game.gameId, token: latest.phaseToken, round: latest.currentRound });
    }
    const reveal = richCalls().find((c) =>
      JSON.stringify(c.params.rich_message).includes('answers"') || JSON.stringify(c.params.rich_message).includes(' answers'));
    assert.ok(reveal, 'expected answers reveal');
    assert.ok(collectCustomEmoji(reveal.params.rich_message.blocks)
      .some((n) => n.custom_emoji_id === iconId('news')));

    const votes = richCalls().filter((c) => c.params?.ephemeral_message_parameters
      && JSON.stringify(c.params.rich_message).includes("Who's the imposter"));
    assert.ok(votes.length >= 1, 'expected vote prompts');
    for (const v of votes) {
      const blocks = v.params.rich_message.blocks;
      assert.deepEqual(blocks.find((b) => b.type === 'heading').text[0], richEmoji('alert'));
      for (const b of blocks.filter((x) => x.type === 'buttons')) {
        for (const btn of b.buttons) assert.equal(typeof btn.text, 'string');
      }
    }

    latest = await getGameById(game.gameId);
    const imposterId = latest.imposterId;
    for (const user of [HOST, P2, P3]) {
      if (user.id === imposterId) continue;
      await castVote({ gameId: game.gameId, voterId: user.id, targetId: imposterId, round: latest.currentRound });
    }
    latest = await getGameById(game.gameId);
    if (latest.state === STATES.VOTING) {
      now = latest.phaseEndsAt + 1;
      clock.now = () => now;
      await endVote({ gameId: game.gameId, token: latest.phaseToken, round: latest.currentRound });
    }

    const results = richCalls().find((c) => JSON.stringify(c.params.rich_message).includes('Results'));
    assert.ok(results, 'expected results');
    const rNodes = collectCustomEmoji(results.params.rich_message.blocks);
    assertValidNodes(rNodes, 'results');
    assert.ok(rNodes.some((n) => n.custom_emoji_id === iconId('crown')));
    assert.ok(rNodes.some((n) => n.custom_emoji_id === iconId('trophy') || n.custom_emoji_id === iconId('skull')));

    const over = richCalls().find((c) => JSON.stringify(c.params.rich_message).includes('Game over'));
    assert.ok(over, 'expected game over');
    const oNodes = collectCustomEmoji(over.params.rich_message.blocks);
    assert.ok(oNodes.some((n) => n.custom_emoji_id === iconId('trophy')));
    assert.ok(oNodes.some((n) => n.custom_emoji_id === iconId('crown')));

    for (const call of richCalls()) {
      for (const n of collectCustomEmoji(call.params.rich_message)) {
        assert.ok(IDS.has(n.custom_emoji_id), 'unknown id ' + n.custom_emoji_id);
      }
    }
  });

  it('leaderboard shows the crown on rank 1 and the coin on the Points header', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    await startRound(game);
    for (const user of [HOST, P2, P3]) await submitAnswer({ userId: user.id, text: 'x' });
    let latest = await getGameById(game.gameId);
    if (latest.state === STATES.ANSWERING) {
      now = latest.phaseEndsAt + 1;
      clock.now = () => now;
      await endAnswer({ gameId: game.gameId, token: latest.phaseToken, round: latest.currentRound });
    }
    latest = await getGameById(game.gameId);
    for (const user of [HOST, P2, P3]) {
      if (user.id === latest.imposterId) continue;
      await castVote({ gameId: game.gameId, voterId: user.id, targetId: latest.imposterId, round: latest.currentRound });
    }
    latest = await getGameById(game.gameId);
    if (latest.state === STATES.VOTING) {
      now = latest.phaseEndsAt + 1;
      clock.now = () => now;
      await endVote({ gameId: game.gameId, token: latest.phaseToken, round: latest.currentRound });
    }
    await dispatchMessage(groupMessage(HOST, '/leaderboard'));
    const lb = richCalls().find((c) => JSON.stringify(c.params.rich_message).includes('leaderboard'));
    assert.ok(lb, 'expected leaderboard rich message');
    const blocks = lb.params.rich_message.blocks;
    assert.deepEqual(blocks.find((b) => b.type === 'heading').text[0], richEmoji('trophy'));
    const rows = blocks.find((b) => b.type === 'table').cells;
    assert.deepEqual(rows[0][2].text[0], richEmoji('coin'));
    assert.deepEqual(rows[1][0].text[0], richEmoji('crown'));
  });

  it('HTML notices and the vote confirmation use <tg-emoji>, callback toasts stay plain', async () => {
    const game = await lobby(1);
    await joinGame({ gameId: game.gameId, user: HOST });
    const joined = findCalls('sendMessage').find((c) => String(c.params?.text || '').includes('joined.'));
    assert.ok(joined.params.text.startsWith(htmlEmoji('thumbsUp')));

    await dispatchMessage(dm(STRANGER, '/startgame'));
    const groupOnly = findCalls('sendMessage').find((c) => String(c.params?.text || '').includes('only works in a group'));
    assert.ok(groupOnly.params.text.startsWith(htmlEmoji('blocked')));

    const game2 = game;
    for (const user of [P2, P3]) assert.equal((await joinGame({ gameId: game2.gameId, user })).ok, true);
    await startVoting(game2, [HOST, P2, P3]);
    const voting = await getGameById(game2.gameId);
    const target = HOST.id;
    await handleCallback({
      id: 'cb-confirm',
      from: P2,
      data: 'vote:' + game2.gameId + ':1:' + target,
      message: { message_id: 9, chat: { id: CHAT }, ephemeral_message_id: 77 },
    });
    const edit = [...findCalls('editEphemeralMessageText'), ...findCalls('editMessageText')].at(-1);
    assert.ok(edit, 'expected vote confirmation edit');
    assert.ok(edit.params.text.startsWith(htmlEmoji('thumbsUp')));
    assert.ok(edit.params.text.includes('Voted for'));
    for (const call of findCalls('answerCallbackQuery')) {
      assert.equal(String(call.params?.text || '').includes('<tg-emoji'), false);
    }
  });

  it('reactJoin tries the custom star reaction first', async () => {
    const game = await lobby(1);
    await joinGame({ gameId: game.gameId, user: HOST });
    const reactions = findCalls('setMessageReaction');
    assert.equal(reactions.length, 1);
    assert.deepEqual(reactions[0].params.reaction, [{ type: 'custom_emoji', custom_emoji_id: iconId('star') }]);
    assert.equal(reactions[0].params.message_id, game.joinMessageId ?? reactions[0].params.message_id);
  });

  it('reactJoin falls back to 🎉 when the custom emoji reaction is rejected', async () => {
    const game = await lobby(1);
    failApi('setMessageReaction', {
      times: 1,
      error: new BotApiError('REACTION_INVALID', { code: 400, method: 'setMessageReaction' }),
    });
    await joinGame({ gameId: game.gameId, user: HOST });
    const reactions = findCalls('setMessageReaction');
    assert.equal(reactions.length, 2);
    assert.equal(reactions[0].params.reaction[0].type, 'custom_emoji');
    assert.deepEqual(reactions[1].params.reaction, [{ type: 'emoji', emoji: '🎉' }]);
    const { getPlayer } = await import('../tgcloud/lib/store.js');
    assert.equal((await getPlayer(game.gameId, HOST.id)).active, true);
  });
});

function isQuestionPrompt(call) {
  const blob = JSON.stringify(call.params?.rich_message || call.params?.text || '');
  return blob.includes("Clock's ticking") || blob.includes('Open my DM to type your answer');
}

function ephemeralQuestionCalls(users) {
  return getApiCalls().filter((c) =>
    (c.method === 'sendRichMessage' || c.method === 'sendMessage')
    && c.params.chat_id === CHAT
    && c.params.ephemeral_message_parameters
    && isQuestionPrompt(c)
    && users.some((u) => u.id === c.params.ephemeral_message_parameters.receiver_user_id),
  );
}

function dmQuestionCalls(users) {
  return getApiCalls().filter((c) =>
    (c.method === 'sendRichMessage' || c.method === 'sendMessage')
    && users.some((u) => u.id === c.params.chat_id)
    && !c.params.ephemeral_message_parameters
    && isQuestionPrompt(c),
  );
}

function publicGroupSends() {
  return getApiCalls().filter((c) =>
    (c.method === 'sendMessage' || c.method === 'sendRichMessage')
    && c.params.chat_id === CHAT
    && !c.params.ephemeral_message_parameters,
  );
}

describe('ephemeral personal delivery', () => {
  it('sends each secret question as an in-group ephemeral message with a DM jump button', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    await startRound(game);

    const questions = findCalls('sendRichMessage').filter((c) =>
      c.params.chat_id === CHAT
      && c.params.ephemeral_message_parameters
      && isQuestionPrompt(c),
    );
    assert.equal(questions.length, 3);
    const receivers = questions.map((c) => c.params.ephemeral_message_parameters.receiver_user_id).sort();
    assert.deepEqual(receivers, [HOST.id, P2.id, P3.id].sort());
    for (const call of questions) {
      const buttonBlock = (call.params.rich_message.blocks || []).find((b) => b.type === 'buttons');
      assert.ok(buttonBlock, 'expected Answer in DM button');
      assert.equal(buttonBlock.buttons[0].url, 'https://t.me/alice_v2_bot');
    }
    assert.equal(dmQuestionCalls([HOST, P2, P3]).length, 0);

    const header = findCalls('sendMessage').find((c) =>
      c.params.chat_id === CHAT
      && !c.params.ephemeral_message_parameters
      && String(c.params.text || '').includes('Round 1 of'),
    );
    assert.ok(header, 'round header stays public');
  });

  it('falls back to ephemeral HTML questions when rich ephemeral delivery fails', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    failEphemeralRichMessages();
    await startRound(game);

    const htmlQuestions = findCalls('sendMessage').filter((c) =>
      c.params.chat_id === CHAT
      && c.params.ephemeral_message_parameters
      && isQuestionPrompt(c),
    );
    assert.equal(htmlQuestions.length, 3);
    for (const call of htmlQuestions) {
      assert.equal(call.params.reply_markup.inline_keyboard[0][0].url, 'https://t.me/alice_v2_bot');
    }
    assert.equal(dmQuestionCalls([HOST, P2, P3]).length, 0);
    assert.equal((await listActivePlayers(game.gameId)).length, 3);
  });

  it('falls back to a DM question only after ephemeral HTML delivery also fails', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    failEphemeralRichMessages();
    failEphemeralHtmlMessages();
    await startRound(game);

    assert.equal(dmQuestionCalls([HOST, P2, P3]).length, 3);
    for (const call of dmQuestionCalls([HOST, P2, P3])) {
      assert.equal(call.method, 'sendRichMessage');
      const buttonBlock = (call.params.rich_message.blocks || []).find((b) => b.type === 'buttons');
      assert.equal(buttonBlock.buttons[0].url, 'https://t.me/alice_v2_bot');
    }
    assert.equal((await getGameById(game.gameId)).state, STATES.ANSWERING);
    assert.equal((await listActivePlayers(game.gameId)).length, 3);
  });

  it('keeps a player when ephemeral question delivery works even if their DM is blocked', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    blockDm(HOST.id);
    await startRound(game);
    const roster = await listActivePlayers(game.gameId);
    assert.equal(roster.length, 3);
    assert.ok(roster.some((p) => p.userId === HOST.id));
    assert.equal((await getGameById(game.gameId)).state, STATES.ANSWERING);
  });

  it('falls back to DM when a single player cannot receive ephemeral questions', async () => {
    const game = await lobby(1);
    await fillLobby(game);
    failEphemeralFor(P2.id);
    await startRound(game);
    assert.equal((await listActivePlayers(game.gameId)).some((p) => p.userId === P2.id), true);
    assert.ok(dmQuestionCalls([P2]).length >= 1);
    assert.equal(dmQuestionCalls([HOST, P3]).length, 0);
  });

  it('sends /help, /listquestions, and group command errors as ephemeral messages', async () => {
    await dispatchMessage(groupMessage(HOST, '/help'));
    const help = findCalls('sendRichMessage').find((c) =>
      c.params.chat_id === CHAT
      && c.params.ephemeral_message_parameters?.receiver_user_id === HOST.id
      && JSON.stringify(c.params.rich_message).includes('Social Deduction Game'),
    );
    assert.ok(help, 'expected ephemeral /help');
    assert.equal(findCalls('sendRichMessage').filter((c) =>
      c.params.chat_id === CHAT && !c.params.ephemeral_message_parameters
      && JSON.stringify(c.params.rich_message).includes('Social Deduction Game'),
    ).length, 0);

    await dispatchMessage(dm(HOST, '/help'));
    const dmHelp = findCalls('sendRichMessage').find((c) =>
      c.params.chat_id === HOST.id
      && !c.params.ephemeral_message_parameters
      && JSON.stringify(c.params.rich_message).includes('Social Deduction Game'),
    );
    assert.ok(dmHelp, 'DM /help stays a normal private message');

    await db.insert(sudoUsers).values({ userId: HOST.id, addedAt: now }).run();
    await dispatchMessage(groupMessage(HOST, '/listquestions'));
    const listed = findCalls('sendRichMessage').find((c) =>
      c.params.chat_id === CHAT
      && c.params.ephemeral_message_parameters?.receiver_user_id === HOST.id
      && JSON.stringify(c.params.rich_message).includes('Questions'),
    );
    assert.ok(listed, 'expected ephemeral /listquestions');

    await dispatchMessage(groupMessage(STRANGER, '/extend 20'));
    const denied = findCalls('sendMessage').find((c) =>
      c.params.chat_id === CHAT
      && c.params.ephemeral_message_parameters?.receiver_user_id === STRANGER.id
      && String(c.params.text || '').includes('Nothing to extend'),
    );
    assert.ok(denied, 'expected ephemeral permission/validation error');
  });

  it('falls back to DM when a personal group command ephemeral reply fails', async () => {
    failEphemeralRichMessages();
    failEphemeralHtmlMessages();
    await dispatchMessage(groupMessage(HOST, '/help'));
    const dmHelp = findCalls('sendRichMessage').find((c) =>
      c.params.chat_id === HOST.id
      && !c.params.ephemeral_message_parameters
      && JSON.stringify(c.params.rich_message).includes('Social Deduction Game'),
    );
    assert.ok(dmHelp, 'expected DM fallback for /help');

    await dispatchMessage(groupMessage(STRANGER, '/startgame 99'));
    const dmError = findCalls('sendMessage').find((c) =>
      c.params.chat_id === STRANGER.id
      && !c.params.ephemeral_message_parameters
      && String(c.params.text || '').includes('Usage: /startgame'),
    );
    assert.ok(dmError, 'expected DM fallback for group command error');
  });

  it('keeps lobby, join, leave, and leaderboard messages public in the group', async () => {
    const game = await lobby(1);
    const lobbyMsg = findCalls('sendRichMessage').find((c) =>
      JSON.stringify(c.params.rich_message).includes('A new game is starting'),
    );
    assert.equal(lobbyMsg.params.chat_id, CHAT);
    assert.equal(lobbyMsg.params.ephemeral_message_parameters, undefined);

    await joinGame({ gameId: game.gameId, user: HOST });
    const joined = findCalls('sendMessage').find((c) => String(c.params?.text || '').includes('joined.'));
    assert.equal(joined.params.chat_id, CHAT);
    assert.equal(joined.params.ephemeral_message_parameters, undefined);

    await fillLobbyUsers(game, [P2, P3]);
    await dispatchMessage(groupMessage(P2, '/leave'));
    const left = findCalls('sendMessage').find((c) => String(c.params?.text || '').includes('left the game'));
    assert.equal(left.params.chat_id, CHAT);
    assert.equal(left.params.ephemeral_message_parameters, undefined);

    await dispatchMessage(groupMessage(HOST, '/leaderboard'));
    const emptyBoard = findCalls('sendMessage').find((c) => String(c.params?.text || '').includes('leaderboard'));
    if (emptyBoard) {
      assert.equal(emptyBoard.params.ephemeral_message_parameters, undefined);
    }
    assert.ok(publicGroupSends().length >= 3);
  });
});

describe('/start help button', () => {
  it('edits the /start message in place instead of sending a new help message', async () => {
    await dispatchMessage(dm(HOST, '/start'));
    const before = findCalls('sendRichMessage').length;
    await handleCallback({
      id: 'cb-help',
      from: HOST,
      data: 'show_help',
      message: { message_id: 101, chat: { id: HOST.id, type: 'private' } },
    });
    assert.equal(findCalls('sendRichMessage').length, before);
    const edits = findCalls('editMessageText');
    assert.equal(edits.length, 1);
    assert.equal(edits[0].params.chat_id, HOST.id);
    assert.equal(edits[0].params.message_id, 101);
    const blocks = edits[0].params.rich_message.blocks;
    assert.ok(JSON.stringify(blocks).includes('Social Deduction Game'));
    const buttonBlock = blocks.find((b) => b.type === 'buttons');
    assert.equal(buttonBlock.buttons[0].callback_data, 'show_start');
    assert.equal(edits[0].params.reply_markup.inline_keyboard.length, 0);
    assert.equal(findCalls('editEphemeralMessageText').length, 0);
  });

  it('restores the /start view in place from the Back button', async () => {
    await dispatchMessage(dm(HOST, '/start'));
    await handleCallback({
      id: 'cb-help',
      from: HOST,
      data: 'show_help',
      message: { message_id: 101, chat: { id: HOST.id, type: 'private' } },
    });
    await handleCallback({
      id: 'cb-back',
      from: HOST,
      data: 'show_start',
      message: { message_id: 101, chat: { id: HOST.id, type: 'private' } },
    });
    const edits = findCalls('editMessageText');
    assert.equal(edits.length, 2);
    const blocks = edits[1].params.rich_message.blocks;
    const buttonBlock = blocks.find((b) => b.type === 'buttons');
    assert.equal(buttonBlock.buttons[0].callback_data, 'show_help');
    assert.equal(buttonBlock.buttons[1].url, 'https://t.me/monarchsama');
    assert.equal(edits[1].params.reply_markup.inline_keyboard.length, 0);
    assert.equal(findCalls('sendRichMessage').filter((c) =>
      (c.params?.rich_message?.blocks || []).some((b) => b.type === 'buttons'),
    ).length, 1);
  });

  it('falls back to a new help message only when editing the /start message fails', async () => {
    await dispatchMessage(dm(HOST, '/start'));
    failApi('editMessageText', {
      times: 2,
      error: new BotApiError('message to edit not found', { code: 400, method: 'editMessageText' }),
    });
    await handleCallback({
      id: 'cb-help-fail',
      from: HOST,
      data: 'show_help',
      message: { message_id: 101, chat: { id: HOST.id, type: 'private' } },
    });
    const help = findCalls('sendRichMessage').find((c) =>
      JSON.stringify(c.params.rich_message).includes('Social Deduction Game'),
    );
    assert.ok(help, 'expected fallback help message');
    assert.equal(help.params.chat_id, HOST.id);
    const buttonBlock = help.params.rich_message.blocks.find((b) => b.type === 'buttons');
    assert.equal(buttonBlock.buttons[0].callback_data, 'show_start');
  });

  it('edits an ephemeral /start help press in place', async () => {
    await handleCallback({
      id: 'cb-help-eph',
      from: HOST,
      data: 'show_help',
      message: {
        message_id: 0,
        ephemeral_message_id: 55,
        chat: { id: CHAT, type: 'supergroup' },
      },
    });
    const edits = findCalls('editEphemeralMessageText');
    assert.equal(edits.length, 1);
    assert.equal(edits[0].params.chat_id, CHAT);
    assert.equal(edits[0].params.receiver_user_id, HOST.id);
    assert.equal(edits[0].params.ephemeral_message_id, 55);
    assert.equal(edits[0].params.rich_message, undefined);
    assert.equal(edits[0].params.parse_mode, 'HTML');
    assert.ok(String(edits[0].params.text || '').includes('Social Deduction Game'));
    assert.ok(String(edits[0].params.text || '').includes(htmlEmoji('chat')));
    assert.ok(String(edits[0].params.text || '').includes(htmlEmoji('index')));
    assert.equal(edits[0].params.reply_markup.inline_keyboard[0][0].callback_data, 'show_start');
    assert.equal(findCalls('sendRichMessage').length, 0);
  });

  it('keeps AdaptivePixelEmoji on group Help and Back by editing with HTML tg-emoji', async () => {
    await dispatchMessage(groupMessage(HOST, '/start'));
    await handleCallback({
      id: 'cb-help-group',
      from: HOST,
      data: 'show_help',
      message: { message_id: 101, chat: { id: CHAT, type: 'supergroup' } },
    });
    const helpEdit = findCalls('editMessageText').at(-1);
    assert.ok(helpEdit, 'expected in-place group help edit');
    assert.equal(helpEdit.params.chat_id, CHAT);
    assert.equal(helpEdit.params.rich_message, undefined);
    assert.equal(helpEdit.params.parse_mode, 'HTML');
    assert.ok(helpEdit.params.text.includes(htmlEmoji('chat')));
    assert.ok(helpEdit.params.text.includes(htmlEmoji('index')));
    assert.equal(helpEdit.params.text.includes('💬 Alice'), false);
    assert.equal(helpEdit.params.reply_markup.inline_keyboard[0][0].callback_data, 'show_start');
    assert.equal(helpEdit.params.reply_markup.inline_keyboard[0][0].icon_custom_emoji_id, iconId('chat'));

    await handleCallback({
      id: 'cb-back-group',
      from: HOST,
      data: 'show_start',
      message: { message_id: 101, chat: { id: CHAT, type: 'supergroup' } },
    });
    const startEdit = findCalls('editMessageText').at(-1);
    assert.equal(startEdit.params.rich_message, undefined);
    assert.equal(startEdit.params.parse_mode, 'HTML');
    assert.ok(startEdit.params.text.includes(htmlEmoji('chat')));
    assert.ok(startEdit.params.text.includes("I'm <b>Alice</b>"));
    assert.equal(startEdit.params.reply_markup.inline_keyboard[0][0].callback_data, 'show_help');
    assert.equal(startEdit.params.reply_markup.inline_keyboard[0][0].icon_custom_emoji_id, iconId('bookmark'));
    assert.equal(startEdit.params.reply_markup.inline_keyboard[0][1].icon_custom_emoji_id, iconId('alert'));
  });

  it('keeps AdaptivePixelEmoji on ephemeral group Help and Back edits', async () => {
    const message = {
      message_id: 0,
      ephemeral_message_id: 77,
      chat: { id: CHAT, type: 'supergroup' },
    };
    await handleCallback({
      id: 'cb-help-eph-emoji',
      from: HOST,
      data: 'show_help',
      message,
    });
    await handleCallback({
      id: 'cb-back-eph-emoji',
      from: HOST,
      data: 'show_start',
      message,
    });
    const edits = findCalls('editEphemeralMessageText');
    assert.equal(edits.length, 2);
    for (const edit of edits) {
      assert.equal(edit.params.rich_message, undefined);
      assert.equal(edit.params.parse_mode, 'HTML');
      assert.ok(edit.params.text.includes('<tg-emoji emoji-id="'));
    }
    assert.ok(edits[0].params.text.includes(htmlEmoji('chat')));
    assert.ok(edits[0].params.text.includes(htmlEmoji('index')));
    assert.equal(edits[0].params.reply_markup.inline_keyboard[0][0].callback_data, 'show_start');
    assert.ok(edits[1].params.text.includes(htmlEmoji('chat')));
    assert.equal(edits[1].params.reply_markup.inline_keyboard[0][0].callback_data, 'show_help');
  });

  it('still edits DM Help with rich custom_emoji nodes', async () => {
    await dispatchMessage(dm(HOST, '/start'));
    await handleCallback({
      id: 'cb-help-dm-emoji',
      from: HOST,
      data: 'show_help',
      message: { message_id: 101, chat: { id: HOST.id, type: 'private' } },
    });
    const edit = findCalls('editMessageText').at(-1);
    assert.ok(edit.params.rich_message);
    const blob = JSON.stringify(edit.params.rich_message);
    assert.ok(blob.includes(iconId('chat')));
    assert.ok(blob.includes(iconId('index')));
    assert.equal(edit.params.text, undefined);
  });
});

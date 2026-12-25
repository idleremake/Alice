import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  resetMock, getQueuedTasks, findCalls, setChatMember, getApiCalls,
} from './mock-sdk.js';
import { clock } from '../tgcloud/lib/clock.js';
import { db } from './mock-sdk.js';
import { sudoUsers, games, answers, votes } from '../tgcloud/schema.js';
import {
  createGame, joinGame, extendJoin, forceStart, endGame, endJoin, endAnswer, endVote,
  submitAnswer, castVote, nextRound, leaveGame, getGameById, getActiveGameByChat,
} from '../tgcloud/lib/engine.js';
import { dispatchMessage } from '../tgcloud/lib/commands.js';
import handleCallback from '../tgcloud/handlers/callback_query.js';
import { ANSWER_MAX_CHARS, STATES } from '../tgcloud/lib/config.js';
import { seedStarterQuestions, pickQuestion, pickImposter } from '../tgcloud/lib/questions.js';
import { STARTER_QUESTIONS } from '../tgcloud/lib/questions-bank.js';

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

    assert.equal((await castVote({ gameId: game.gameId, voterId: HOST.id, targetId: HOST.id })).error, 'self');
    assert.equal((await castVote({ gameId: game.gameId, voterId: P3.id, targetId: HOST.id })).error, 'no_answer');
    assert.equal((await castVote({ gameId: game.gameId, voterId: HOST.id, targetId: 555 })).error, 'invalid_target');
    assert.equal((await castVote({ gameId: game.gameId, voterId: STRANGER.id, targetId: HOST.id })).error, 'not_in');

    const first = await castVote({ gameId: game.gameId, voterId: HOST.id, targetId: P2.id });
    assert.equal(first.ok, true);
    assert.equal((await castVote({ gameId: game.gameId, voterId: HOST.id, targetId: P3.id })).error, 'already');

    await handleCallback({
      id: 'cb1',
      from: P2,
      data: `vote:${game.gameId}:${HOST.id}`,
      message: { message_id: 9, chat: { id: P2.id } },
    });
    const stored = await db.select().from(votes).all();
    assert.equal(stored.length, 2);
  });
});

describe('no-repeat questions and imposters', () => {
  it('ships a fresh starter bank of 120–140 unique pairs', () => {
    assert.ok(STARTER_QUESTIONS.length >= 120 && STARTER_QUESTIONS.length <= 140);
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
        gameId: game.gameId, voterId: user.id, targetId: user.id === target ? P3.id : target,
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
});

async function getActiveGameByUserSafe(userId) {
  const { getActiveGameByUser } = await import('../tgcloud/lib/store.js');
  return getActiveGameByUser(userId);
}

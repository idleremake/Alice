import { table, integer, text, boolean, json, index, uniqueIndex } from 'sdk/db';

export const games = table('games', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  gameId: text('game_id').notNull().unique(),
  chatId: integer('chat_id').notNull(),
  chatName: text('chat_name').notNull(),
  hostId: integer('host_id').notNull(),
  rounds: integer('rounds').notNull(),
  currentRound: integer('current_round').notNull().default(0),
  state: text('state').notNull(),
  joinMessageId: integer('join_message_id'),
  joinEndsAt: integer('join_ends_at'),
  phaseEndsAt: integer('phase_ends_at'),
  phaseToken: integer('phase_token').notNull().default(0),
  questionId: integer('question_id'),
  question: text('question'),
  imposterQuestion: text('imposter_question'),
  imposterId: integer('imposter_id'),
  usedQuestionIds: json('used_question_ids'),
  usedImposterIds: json('used_imposter_ids'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  chatIdx: index('idx_games_chat').on(t.chatId),
  stateIdx: index('idx_games_state').on(t.state),
}));

export const activeChats = table('active_chats', {
  chatId: integer('chat_id').primaryKey(),
  gameId: text('game_id').notNull(),
});

export const activeUsers = table('active_users', {
  userId: integer('user_id').primaryKey(),
  gameId: text('game_id').notNull(),
  chatId: integer('chat_id').notNull(),
});

export const players = table('players', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  gameId: text('game_id').notNull(),
  userId: integer('user_id').notNull(),
  firstName: text('first_name').notNull(),
  username: text('username'),
  active: boolean('active').notNull().default(true),
  joinedAt: integer('joined_at').notNull(),
}, (t) => ({
  gameUser: uniqueIndex('uidx_players_game_user').on(t.gameId, t.userId),
  gameIdx: index('idx_players_game').on(t.gameId),
}));

export const answers = table('answers', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  gameId: text('game_id').notNull(),
  round: integer('round').notNull(),
  userId: integer('user_id').notNull(),
  text: text('text').notNull(),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  uniq: uniqueIndex('uidx_answers_round_user').on(t.gameId, t.round, t.userId),
}));

export const votes = table('votes', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  gameId: text('game_id').notNull(),
  round: integer('round').notNull(),
  voterId: integer('voter_id').notNull(),
  targetId: integer('target_id').notNull(),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  uniq: uniqueIndex('uidx_votes_round_voter').on(t.gameId, t.round, t.voterId),
}));

export const roundResults = table('round_results', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  gameId: text('game_id').notNull(),
  round: integer('round').notNull(),
  imposterId: integer('imposter_id').notNull(),
  caught: boolean('caught').notNull(),
  voteTally: json('vote_tally'),
}, (t) => ({
  uniq: uniqueIndex('uidx_results_game_round').on(t.gameId, t.round),
}));

export const questions = table('questions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  category: text('category').notNull(),
  question: text('question').notNull(),
  imposterQuestion: text('imposter_question').notNull(),
  source: text('source').notNull().default('starter'),
  enabled: boolean('enabled').notNull().default(true),
  createdBy: integer('created_by'),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  catIdx: index('idx_questions_category').on(t.category),
}));

export const scores = table('scores', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull(),
  chatId: integer('chat_id').notNull(),
  displayName: text('display_name').notNull(),
  points: integer('points').notNull().default(0),
  gamesPlayed: integer('games_played').notNull().default(0),
  roundsPlayed: integer('rounds_played').notNull().default(0),
  impostersCaught: integer('imposters_caught').notNull().default(0),
  imposterWins: integer('imposter_wins').notNull().default(0),
}, (t) => ({
  uniq: uniqueIndex('uidx_scores_user_chat').on(t.userId, t.chatId),
  chatPoints: index('idx_scores_chat_points').on(t.chatId, t.points),
}));

export const sudoUsers = table('sudo_users', {
  userId: integer('user_id').primaryKey(),
  addedAt: integer('added_at').notNull(),
});

export const bankMeta = table('bank_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

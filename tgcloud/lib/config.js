/** Game timings and feature flags. Serverless modules cannot read process.env. */

export const JOIN_DURATION = 60;
export const ANSWER_DURATION = 60;
export const VOTE_DURATION = 90;
export const BETWEEN_ROUNDS = 5;
export const JOIN_TICK_SECONDS = 10;
export const EXTEND_DEFAULT = 20;
export const EXTEND_MIN = 5;
export const EXTEND_MAX = 120;
export const DEFAULT_ROUNDS = 3;
export const MAX_ROUNDS = 10;
export const MIN_PLAYERS = 3;
export const ANSWER_MAX_CHARS = 4000;
export const STALE_GAME_SECONDS = 2 * 60 * 60;
export const WATCHDOG_GRACE_SECONDS = 8;
export const ISSUES_LINK = 'https://t.me/monarchsama';

/** HTML widgets stay off unless this is flipped. Production default is false. */
export const ENABLE_WIDGETS = false;

/** Optional bootstrap sudo IDs. Additional sudo users live in the sudo_users table. */
export const SUDO_USER_IDS = [6294805935];

export const EFFECTS = {
  party: '5046509860389126442',
  fire: '5104841245755180586',
  thumbsUp: '5107584321108051014',
};

export const STATES = {
  JOINING: 'joining',
  ANSWERING: 'answering',
  VOTING: 'voting',
  BETWEEN_ROUNDS: 'between_rounds',
  ENDED: 'ended',
};

export const GLOBAL_CHAT_ID = 0;

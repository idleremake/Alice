/** In-memory stand-in for the Telegram Serverless SDK. */

class BotApiError extends Error {
  constructor(description, { code = 400, method = '', parameters = {} } = {}) {
    super(description);
    this.name = 'BotApiError';
    this.code = code;
    this.description = description;
    this.method = method;
    this.parameters = parameters;
  }
}

class TaskError extends Error {
  constructor(description) {
    super(description);
    this.name = 'TaskError';
    this.description = description;
  }
}

function col(kind, name, extra = {}) {
  const c = {
    kind,
    name: name,
    jsName: name,
    _unique: false,
    _pk: false,
    _auto: false,
    _notNull: false,
    _default: undefined,
    primaryKey(opts = {}) {
      c._pk = true;
      c._auto = Boolean(opts.autoIncrement);
      return c;
    },
    unique() {
      c._unique = true;
      return c;
    },
    notNull() {
      c._notNull = true;
      return c;
    },
    default(v) {
      c._default = v;
      return c;
    },
  };
  Object.assign(c, extra);
  return c;
}

export function integer(name) { return col('integer', name); }
export function text(name) { return col('text', name); }
export function boolean(name) { return col('boolean', name); }
export function json(name) { return col('json', name); }
export function real(name) { return col('real', name); }

export function index(name) {
  return { name, unique: false, on(...cols) { this.cols = cols; return this; }, where() { return this; } };
}
export function uniqueIndex(name) {
  return { name, unique: true, on(...cols) { this.cols = cols; return this; }, where() { return this; } };
}
export function unique(name) {
  return uniqueIndex(name);
}

export function table(name, columns, extras) {
  const t = { __table: true, name, columns, extras: extras ? extras(columns) : {} };
  for (const [jsName, column] of Object.entries(columns)) {
    column.jsName = jsName;
    column.table = t;
    t[jsName] = column;
  }
  registerTable(t);
  return t;
}

export function sql(strings, ...values) {
  return { __sql: true, strings: [...strings], values };
}
sql.raw = (s) => ({ __sql: true, raw: s, strings: [s], values: [] });

function pred(op, left, right) {
  return { op, left, right };
}
export const eq = (a, b) => pred('eq', a, b);
export const ne = (a, b) => pred('ne', a, b);
export const gt = (a, b) => pred('gt', a, b);
export const gte = (a, b) => pred('gte', a, b);
export const lt = (a, b) => pred('lt', a, b);
export const lte = (a, b) => pred('lte', a, b);
export const and = (...args) => ({ op: 'and', args: args.filter(Boolean) });
export const or = (...args) => ({ op: 'or', args: args.filter(Boolean) });
export const not = (a) => ({ op: 'not', arg: a });
export const inArray = (a, list) => pred('in', a, list);
export const isNull = (a) => pred('isnull', a, null);
export const isNotNull = (a) => pred('isnotnull', a, null);
export const desc = (c) => ({ dir: 'desc', col: c });
export const asc = (c) => ({ dir: 'asc', col: c });
export const count = () => ({ __agg: 'count' });

const tables = new Map();
const apiCalls = [];
const queuedTasks = [];
const cacheStore = new Map();
const kvStore = new Map();
let messageSeq = 100;
const chatMembers = new Map();
const dmBlocked = new Set();
const richDmBlocked = new Set();
const dmSendCount = new Map();
const apiFailures = new Map();
let failEphemeralRich = false;
let failEphemeralSend = false;
const ephemeralBlockedUsers = new Set();

function registerTable(t) {
  if (!tables.has(t.name)) {
    tables.set(t.name, { def: t, rows: [], auto: 1 });
  } else {
    tables.get(t.name).def = t;
  }
}

function storeOf(tableRef) {
  const name = tableRef.name || tableRef;
  if (!tables.has(name)) tables.set(name, { def: tableRef, rows: [], auto: 1 });
  return tables.get(name);
}

function colJsName(column) {
  if (!column) return null;
  if (typeof column === 'string') return column;
  return column.jsName || column.name;
}

function readValue(row, column) {
  const key = colJsName(column);
  return row[key];
}

function matchPred(row, p) {
  if (!p) return true;
  if (p.op === 'and') return p.args.every((x) => matchPred(row, x));
  if (p.op === 'or') return p.args.some((x) => matchPred(row, x));
  if (p.op === 'not') return !matchPred(row, p.arg);
  const left = p.left?.__table ? p.left : readValue(row, p.left);
  const right = p.right?.jsName ? readValue(row, p.right) : p.right;
  switch (p.op) {
    case 'eq': return left === right || (left == null && right == null);
    case 'ne': return left !== right;
    case 'gt': return left > right;
    case 'gte': return left >= right;
    case 'lt': return left < right;
    case 'lte': return left <= right;
    case 'in': return (right || []).includes(left);
    case 'isnull': return left == null;
    case 'isnotnull': return left != null;
    default: return true;
  }
}

function uniqueKeys(def) {
  const keys = [];
  for (const column of Object.values(def.columns)) {
    if (column._pk || column._unique) keys.push([column.jsName]);
  }
  for (const extra of Object.values(def.extras || {})) {
    if (extra?.unique && extra.cols) {
      keys.push(extra.cols.map((c) => c.jsName));
    }
  }
  return keys;
}

function violatesUnique(store, row, ignoreId) {
  for (const key of uniqueKeys(store.def)) {
    const hit = store.rows.find((r) => {
      if (ignoreId != null && r.id === ignoreId) return false;
      return key.every((k) => r[k] === row[k]);
    });
    if (hit) return true;
  }
  return false;
}

function applyDefaults(def, values) {
  const row = { ...values };
  for (const column of Object.values(def.columns)) {
    if (row[column.jsName] === undefined && column._default !== undefined && !column._default?.__sql) {
      row[column.jsName] = column._default;
    }
  }
  return row;
}

function evalSetValue(row, value) {
  if (value && value.__sql) {
    const joined = (value.strings || []).join('?');
    if (joined.includes('+ 1') || joined.includes('+1')) {
      const colRef = value.values.find((v) => v?.jsName);
      const key = colRef?.jsName;
      if (key) return (row[key] || 0) + 1;
    }
  }
  return value;
}

class SelectBuilder {
  constructor(proj) {
    this.proj = proj;
    this._table = null;
    this._where = null;
    this._order = [];
    this._limit = null;
  }
  from(t) { this._table = t; return this; }
  where(...args) { this._where = args.length === 1 ? args[0] : and(...args); return this; }
  orderBy(...args) { this._order = args; return this; }
  limit(n) { this._limit = n; return this; }
  offset() { return this; }
  groupBy() { return this; }
  having() { return this; }
  distinct() { return this; }
  _rows() {
    const store = storeOf(this._table);
    let rows = store.rows.filter((r) => matchPred(r, this._where)).map((r) => ({ ...r }));
    if (this._order.length) {
      rows.sort((a, b) => {
        for (const o of this._order) {
          const key = colJsName(o.col || o);
          const dir = o.dir === 'desc' ? -1 : 1;
          if (a[key] < b[key]) return -1 * dir;
          if (a[key] > b[key]) return 1 * dir;
        }
        return 0;
      });
    }
    if (this._limit != null) rows = rows.slice(0, this._limit);
    return rows;
  }
  async all() { return this._rows(); }
  async get() { return this._rows()[0] || null; }
  async values() { return this._rows().map((r) => Object.values(r)); }
}

class InsertBuilder {
  constructor(t) { this._table = t; this._values = null; this._returning = false; this._conflict = null; }
  values(v) { this._values = v; return this; }
  returning() { this._returning = true; return this; }
  onConflictDoUpdate() { this._conflict = 'update'; return this; }
  onConflictDoNothing() { this._conflict = 'nothing'; return this; }
  async run() {
    const store = storeOf(this._table);
    const list = Array.isArray(this._values) ? this._values : [this._values];
    const out = [];
    for (const raw of list) {
      const row = applyDefaults(store.def, raw);
      const pk = Object.values(store.def.columns).find((c) => c._pk && c._auto);
      if (pk && row[pk.jsName] == null) {
        row[pk.jsName] = store.auto++;
      }
      if (violatesUnique(store, row)) {
        if (this._conflict === 'nothing') continue;
        const err = new Error('UNIQUE constraint failed');
        err.code = 'SQLITE_CONSTRAINT';
        throw err;
      }
      store.rows.push(row);
      out.push({ ...row });
    }
    return this._returning ? out : { rowsAffected: out.length, lastInsertRowid: out.at(-1)?.id || 0, rows: out };
  }
}

class UpdateBuilder {
  constructor(t) { this._table = t; this._set = {}; this._where = null; this._returning = false; }
  set(v) { this._set = v; return this; }
  where(...args) { this._where = args.length === 1 ? args[0] : and(...args); return this; }
  returning() { this._returning = true; return this; }
  async run() {
    const store = storeOf(this._table);
    const updated = [];
    for (const row of store.rows) {
      if (!matchPred(row, this._where)) continue;
      for (const [k, v] of Object.entries(this._set)) {
        row[k] = evalSetValue(row, v);
      }
      updated.push({ ...row });
    }
    return this._returning ? updated : { rowsAffected: updated.length, rows: updated };
  }
}

class DeleteBuilder {
  constructor(t) { this._table = t; this._where = null; }
  where(...args) { this._where = args.length === 1 ? args[0] : and(...args); return this; }
  async run() {
    const store = storeOf(this._table);
    const keep = [];
    let n = 0;
    for (const row of store.rows) {
      if (matchPred(row, this._where)) n++;
      else keep.push(row);
    }
    store.rows = keep;
    return { rowsAffected: n, rows: [] };
  }
}

export const db = {
  select(proj) { return new SelectBuilder(proj); },
  insert(t) { return new InsertBuilder(t); },
  update(t) { return new UpdateBuilder(t); },
  delete(t) { return new DeleteBuilder(t); },
  async $count(t, where) {
    const store = storeOf(t);
    return store.rows.filter((r) => matchPred(r, where)).length;
  },
  async run() { return { rowsAffected: 0, rows: [] }; },
  async all() { return []; },
  async get() { return null; },
};

function record(method, params) {
  apiCalls.push({ method, params });
}

export const api = new Proxy({}, {
  get(_t, method) {
    if (method === 'getMe') {
      return async () => {
        record('getMe', {});
        return { id: 1, is_bot: true, first_name: 'Alice', username: 'alice_v2_bot' };
      };
    }
    if (method === 'getChatMember') {
      return async ({ chat_id, user_id }) => {
        record('getChatMember', { chat_id, user_id });
        const key = `${chat_id}:${user_id}`;
        const status = chatMembers.get(key) || 'member';
        return { status, user: { id: user_id } };
      };
    }
    return async (params = {}) => {
      record(method, params);
      if (apiFailures.has(method)) {
        const fail = apiFailures.get(method);
        if (fail.remaining > 0) {
          fail.remaining -= 1;
          throw fail.error;
        }
      }
      if ((method === 'sendMessage' || method === 'sendRichMessage') && dmBlocked.has(params.chat_id)) {
        throw new BotApiError('Forbidden: bot was blocked by the user', { code: 403, method });
      }
      if (method === 'sendRichMessage' && richDmBlocked.has(params.chat_id)) {
        throw new BotApiError('Forbidden: bot was blocked by the user', { code: 403, method });
      }
      if (method === 'sendMessage' && richDmBlocked.has(params.chat_id) && (dmSendCount.get(params.chat_id) || 0) >= 1) {
        throw new BotApiError('Forbidden: bot was blocked by the user', { code: 403, method });
      }
      if (method === 'sendRichMessage' && failEphemeralRich && params.ephemeral_message_parameters) {
        throw new BotApiError('rich ephemeral messages unavailable', { code: 400, method });
      }
      if (method === 'sendMessage' && failEphemeralSend && params.ephemeral_message_parameters) {
        throw new BotApiError('ephemeral sendMessage unavailable', { code: 400, method });
      }
      if (
        (method === 'sendMessage' || method === 'sendRichMessage')
        && params.ephemeral_message_parameters
        && ephemeralBlockedUsers.has(params.ephemeral_message_parameters.receiver_user_id)
      ) {
        throw new BotApiError('ephemeral delivery failed for user', { code: 400, method });
      }
      if (method === 'sendMessage' || method === 'sendRichMessage') {
        if (method === 'sendMessage') {
          dmSendCount.set(params.chat_id, (dmSendCount.get(params.chat_id) || 0) + 1);
        }
        messageSeq += 1;
        const sent = {
          message_id: params.ephemeral_message_parameters ? 0 : messageSeq,
          chat: { id: params.chat_id },
          date: Math.floor(Date.now() / 1000),
        };
        if (params.ephemeral_message_parameters) {
          sent.ephemeral_message_id = messageSeq;
          sent.receiver_user = { id: params.ephemeral_message_parameters.receiver_user_id };
        }
        return sent;
      }
      if (method === 'editMessageText') {
        return { message_id: params.message_id, chat: { id: params.chat_id } };
      }
      return true;
    };
  },
});

export const tasks = {
  async enqueue(name, input = {}, opts = {}) {
    queuedTasks.push({ name, input, opts, at: Date.now() });
  },
};

function kvApi(store) {
  return {
    async get(key) { return store.has(key) ? store.get(key).value : null; },
    async set(key, value, opts = {}) { store.set(key, { value, ttl: opts.ttl }); },
    async add(key, value, opts = {}) {
      if (store.has(key)) return false;
      store.set(key, { value, ttl: opts.ttl });
      return true;
    },
    async replace(key, value, opts = {}) {
      if (!store.has(key)) return false;
      store.set(key, { value, ttl: opts.ttl });
      return true;
    },
    async delete(key) { return store.delete(key); },
    async incr(key, delta = 1) {
      const cur = store.has(key) ? Number(store.get(key).value) : 0;
      const next = cur + delta;
      store.set(key, { value: next });
      return next;
    },
    async compareAndSwap(key, expected, value) {
      const cur = store.has(key) ? store.get(key).value : null;
      if (cur !== expected && !(expected === null && !store.has(key))) {
        return { ok: false, value: cur };
      }
      store.set(key, { value });
      return { ok: true, value };
    },
  };
}

export const cache = kvApi(cacheStore);
export const kv = {
  ...kvApi(kvStore),
  async list() { return { keys: [...kvStore.keys()], cursor: null }; },
};

export async function fetch() {
  throw new Error('fetch is mocked');
}

export function resetMock() {
  for (const store of tables.values()) {
    store.rows = [];
    store.auto = 1;
  }
  apiCalls.length = 0;
  queuedTasks.length = 0;
  cacheStore.clear();
  kvStore.clear();
  chatMembers.clear();
  dmBlocked.clear();
  richDmBlocked.clear();
  dmSendCount.clear();
  apiFailures.clear();
  failEphemeralRich = false;
  failEphemeralSend = false;
  ephemeralBlockedUsers.clear();
  messageSeq = 100;
}

export function getApiCalls() { return apiCalls; }
export function getQueuedTasks() { return queuedTasks; }
export function setChatMember(chatId, userId, status) {
  chatMembers.set(`${chatId}:${userId}`, status);
}
export function blockDm(userId) { dmBlocked.add(userId); }
export function blockRichDm(userId) { richDmBlocked.add(userId); }
export function failApi(method, { times = 1, error } = {}) {
  apiFailures.set(method, {
    remaining: times,
    error: error || new Error(`${method} failed`),
  });
}
export function failEphemeralRichMessages() { failEphemeralRich = true; }
export function failEphemeralHtmlMessages() { failEphemeralSend = true; }
export function failEphemeralFor(userId) { ephemeralBlockedUsers.add(userId); }
export function findCalls(method) { return apiCalls.filter((c) => c.method === method); }

export { BotApiError, TaskError };
export class InputFile {}
export class EndpointError extends Error {}
export class CacheError extends Error {}
export class KvError extends Error {}

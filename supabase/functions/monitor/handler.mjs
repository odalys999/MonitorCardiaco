import { decodeBlock, encodeBlock, gzip, gunzip, hash, limitedBytes, originalSize, timestamp, validValue } from './codec.mjs';
import { encryptToken, equalSecret, verifyPassword } from './security.mjs';
import { createUbidots, UbidotsError } from './ubidots.mjs';

const bucket = 'monitor-history';
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const errorStatus = {
  admin: 403, device: 404, job: 404, action: 400, busy: 409, stale: 409, sealed: 409,
  suppressed: 409, conflict: 409, token_duplicate: 409, token_required: 400,
  source_locked: 409, variable: 400, object: 409, rate: 429, integrity: 502,
  authentication: 401, password: 403, input: 400, unavailable: 503, storage_configuration: 503, origin: 403,
};

class RequestError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function check(condition, code = 'input') {
  if (!condition) throw new RequestError(code);
}

function uuid(value) {
  check(typeof value === 'string' && uuidPattern.test(value));
  return value.toLowerCase();
}

function label(value, size = 128) {
  check(typeof value === 'string' && value.length <= size && value.trim().length > 0 && !value.includes('\0'));
  return value.trim();
}

function time(value) {
  try { timestamp(value); } catch { throw new RequestError('input'); }
  return value;
}

function range(input) {
  const from = input.from == null ? null : time(input.from);
  const to = input.to == null ? null : time(input.to);
  check(from === null || to === null || BigInt(from) < BigInt(to));
  return { from, to };
}

function variables(input) {
  check(Array.isArray(input) && input.length >= 1 && input.length <= 3);
  const labels = input.map(value => label(value));
  check(new Set(labels).size === labels.length);
  return labels;
}

function within(row, query) {
  const value = BigInt(row.timestamp);
  return (query.from === null || value >= BigInt(query.from)) && (query.to === null || value < BigInt(query.to))
    && (query.after == null || value > BigInt(query.after));
}

function scope(input) {
  const { mode, ids } = input;
  check(['all', 'device', 'range', 'devices', 'reset'].includes(mode) && Array.isArray(ids) && ids.length <= 100);
  check((mode !== 'device' || ids.length === 1) && (mode !== 'devices' || ids.length > 0)
    && (!['all', 'reset'].includes(mode) || ids.length === 0) && (mode !== 'range' || ids.length <= 1));
  const dates = mode === 'range' ? range(input) : { from: null, to: null };
  check(mode !== 'range' || (dates.from !== null && dates.to !== null));
  return { mode, ids: [...new Set(ids.map(uuid))], ...dates };
}

function sortTimes(left, right) {
  return left.timestamp === right.timestamp
    ? (left.variable < right.variable ? -1 : Number(left.variable > right.variable))
    : (BigInt(left.timestamp) < BigInt(right.timestamp) ? -1 : 1);
}

export function createHandler(config, fetcher = fetch) {
  const { url, publicKey, serviceKey, origins = [] } = config;
  const serviceHeaders = { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey };
  const originList = new Set(origins);

  async function database(method, subject, action, args) {
    const response = await fetcher(url + '/rest/v1/rpc/monitor_' + method, {
      method: 'POST', headers: { ...serviceHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ subject, action, args }),
    });
    check(response.ok, 'unavailable');
    const result = await response.json();
    if (result.error) throw new RequestError(result.error);
    return result;
  }
  const rpc = (subject, write, action, args = {}) => database(write ? 'write' : 'read', subject, action, args);
  const ubidotsDatabase = (subject, action, args = {}) => database('ubidots', subject, action, args);
  const ubidots = createUbidots(fetcher, ubidotsDatabase, config.tokenKey, config.ubidots);

  async function who(request) {
    const auth = request.headers.get('Authorization') ?? '';
    check(auth.startsWith('Bearer ') && auth.length < 10_000, 'authentication');
    const response = await fetcher(url + '/auth/v1/user', { headers: { apikey: publicKey, Authorization: auth } });
    check(response.ok, response.status >= 500 ? 'unavailable' : 'authentication');
    const { id } = await response.json();
    return uuid(id);
  }

  function objectUrl(path) {
    return url + '/storage/v1/object/' + bucket + '/' + path.split('/').map(encodeURIComponent).join('/');
  }

  async function loadBlock(block) {
    try {
      const response = await fetcher(objectUrl(block.path), { headers: serviceHeaders });
      if (!response.ok || !response.body) throw new Error();
      const bytes = await limitedBytes(response.body);
      if (bytes.length !== block.compressed_bytes || await hash(bytes) !== block.sha256) throw new Error();
      const binary = await gunzip(bytes);
      if (binary.length !== block.binary_bytes) throw new Error();
      const decoded = decodeBlock(binary);
      if (decoded.device !== block.device_id || decoded.variable !== block.variable
        || decoded.rows.length !== block.records || decoded.rows[0].timestamp !== block.start_us
        || decoded.rows.at(-1).timestamp !== block.end_us || originalSize(decoded.rows) !== block.original_bytes) throw new Error();
      return decoded.rows;
    } catch {
      throw new RequestError('integrity');
    }
  }

  async function stageBlock(subject, device, variable, rows) {
    const binary = encodeBlock(device, variable, rows);
    const compressed = await gzip(binary);
    const path = subject + '/' + crypto.randomUUID() + '.mch.gz';
    const block = {
      path, device_id: device, variable, records: rows.length,
      start_us: rows[0].timestamp, end_us: rows.at(-1).timestamp,
      original_bytes: originalSize(rows), binary_bytes: binary.length, compressed_bytes: compressed.length,
      sha256: await hash(compressed),
    };
    await rpc(subject, true, 'stage', { path });
    const response = await fetcher(objectUrl(path), { method: 'POST', body: compressed,
      headers: { ...serviceHeaders, 'Content-Type': 'application/gzip', 'x-upsert': 'false' } });
    check(response.ok, 'unavailable');

    const verified = await loadBlock(block);
    check(verified.every((row, index) => row.timestamp === rows[index].timestamp && row.value === rows[index].value), 'integrity');
    return block;
  }

  async function clean(subject, batch = 4) {
    let removed = 0;
    for (; removed < batch; removed++) {
      const { path } = await rpc(subject, true, 'claim_cleanup');
      if (!path) return { removed, more: false };
      const response = await fetcher(url + '/storage/v1/object/' + bucket, {
        method: 'DELETE', headers: { ...serviceHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prefixes: [path] }),
      });
      if (!response.ok) return { removed, more: true };
      await rpc(subject, true, 'finish_cleanup', { path });
    }
    return { removed, more: true };
  }

  async function history(subject, input, countOnly) {
    const query = { ...range(input), device: uuid(input.device), variables: variables(input.variables),
      after: input.after == null ? null : time(input.after) };
    const data = await rpc(subject, false, countOnly ? 'count' : 'history', query);
    if (input.revision != null) check(input.revision === data.revision, 'stale');

    if (countOnly) {
      let total = data.whole;
      for (const block of data.partial) total += (await loadBlock(block)).filter(row => within(row, { ...query, after: null })).length;
      if (data.partial.length) {
        const current = await rpc(subject, false, 'variables', { device: query.device });
        check(current.revision === data.revision, 'stale');
      }
      return { total, revision: data.revision };
    }

    // A page only advances through the earliest end reached across the requested series.
    const frontier = data.blocks.filter(block => block.more).reduce((end, block) =>
      end === null || BigInt(block.end_us) < end ? BigInt(block.end_us) : end, null);
    const rows = data.recent.filter(row => frontier === null || BigInt(row.timestamp) <= frontier)
      .map(row => ({ ...row, tier: 'recent' }));
    for (const block of data.blocks) {
      for (const row of await loadBlock(block)) {
        if (within(row, query) && (frontier === null || BigInt(row.timestamp) <= frontier)) rows.push({ ...row, variable: block.variable, tier: 'archive' });
      }
    }
    rows.sort(sortTimes);
    let end = Math.min(rows.length, 250);
    while (end < rows.length && rows[end].timestamp === rows[end - 1]?.timestamp) end++;
    const next = end < rows.length ? rows[end - 1].timestamp
      : (frontier !== null ? frontier.toString() : null);
    if (data.blocks.length) {
      const current = await rpc(subject, false, 'variables', { device: query.device });
      check(current.revision === data.revision, 'stale');
    }
    return { rows: rows.slice(0, end), next, revision: data.revision };
  }

  async function dispatch(subject, action, input, signal) {
    switch (action) {
      case 'session':
        return { ...await rpc(subject, false, action), ubidots: await ubidotsDatabase(subject, 'list') };
      case 'statistics':
        return rpc(subject, false, action);
      case 'connect-ubidots': {
        const device = input.device == null ? null : uuid(input.device);
        const name = label(input.name, 80);
        const token = label(input.token, 2048);
        check(/^[!-~]+$/.test(token));
        const credentials = await encryptToken(token, subject, config.tokenKey);
        return ubidots.connect(subject, { device, name, token, credentials }, signal);
      }
      case 'validate-ubidots':
        return ubidots.validate(subject, uuid(input.device), signal);
      case 'rename-device':
        return ubidotsDatabase(subject, 'rename', { device: uuid(input.device), name: label(input.name, 80) });
      case 'sync-ubidots':
        return ubidots.sync(subject, uuid(input.device), input.snapshot === true);
      case 'variables':
        return rpc(subject, false, 'variables', { device: uuid(input.device) });
      case 'history':
      case 'count':
        return history(subject, input, action === 'count');
      case 'theme':
        check(['auto', 'light', 'dark'].includes(input.theme));
        return rpc(subject, true, 'theme', { theme: input.theme });
      case 'save-device': {
        const device = input.device == null ? null : uuid(input.device);
        const fields = variables(input.variables);
        check(fields.length === 3);
        const token = input.token ? label(input.token, 2048) : '';
        check(device || token);
        const credentials = token ? await encryptToken(token, subject, config.tokenKey) : {};
        return rpc(subject, true, 'save_device', {
          device, name: label(input.name, 80), label: label(input.label), variables: fields, ...credentials,
        });
      }
      case 'archive': {
        const candidate = await rpc(subject, false, 'archive_candidate', {
          device: input.device ? uuid(input.device) : null, to: time(input.to),
        });
        if (!candidate.rows.length) return { archived: 0 };
        const block = await stageBlock(subject, candidate.device, candidate.variable, candidate.rows);
        await rpc(subject, true, 'archive', { revision: candidate.revision, device: candidate.device, block });
        return { archived: block.records };
      }
      case 'preview-delete':
        return rpc(subject, true, 'preview_delete', { scope: scope(input) });
      case 'start-delete': {
        const job = uuid(input.job);
        check(input.confirmation === 'ELIMINAR' && typeof input.password === 'string'
          && input.password.length > 0 && input.password.length <= 512);
        await rpc(subject, true, 'attempt_delete', { job });
        if (!await verifyPassword(input.password, config.deleteHash)) {
          await rpc(subject, true, 'failed_delete', { job });
          throw new RequestError('password');
        }
        return rpc(subject, true, 'start_delete', { job });
      }
      case 'delete-step': {
        const job = uuid(input.job);
        const candidate = await rpc(subject, false, 'deletion_next', { job });
        if (candidate.status === 'done') {
          const cleanup = await clean(subject).catch(() => ({ removed: 0, more: true }));
          return { status: 'done', mode: candidate.mode, cleanup };
        }
        const old = candidate.block;
        let block = null;
        if (old && candidate.mode === 'range') {
          const { from, to } = candidate.range;
          if (BigInt(old.start_us) < BigInt(from) || BigInt(old.end_us) >= BigInt(to)) {
            const kept = (await loadBlock(old)).filter(row => !within(row, candidate.range));
            if (kept.length) block = await stageBlock(subject, old.device_id, old.variable, kept);
          }
        }
        const result = await rpc(subject, true, 'apply_delete', { job, path: old?.path, block });
        // Logical deletion remains committed if Storage is temporarily unavailable.
        const cleanup = await clean(subject).catch(() => ({ removed: 0, more: true }));
        return { ...result, cleanup };
      }
      case 'cleanup': {
        const session = await rpc(subject, false, 'session');
        check(session.admin, 'admin');
        return clean(subject, 20);
      }
      default:
        throw new RequestError('action');
    }
  }

  async function ingest(request, input) {
    check(config.ingestKey?.length >= 32 && await equalSecret(request.headers.get('X-Monitor-Ingest-Key'), config.ingestKey), 'authentication');
    const subject = uuid(input.owner);
    const device = uuid(input.device);
    const source = label(input.source);
    check(Array.isArray(input.rows) && input.rows.length > 0 && input.rows.length <= 1000);
    const seen = new Map();

    for (const row of input.rows) {
      check(row && typeof row === 'object' && validValue(row.value));
      const variable = label(row.variable);
      const stamp = time(row.timestamp);
      const key = variable + '\0' + stamp;
      const prior = seen.get(key);
      if (prior) check(prior.value === row.value, 'conflict');
      else seen.set(key, { variable, timestamp: stamp, value: row.value });
    }
    return rpc(subject, true, 'ingest', { device, source, rows: [...seen.values()] });
  }

  return async function handle(request) {
    const origin = request.headers.get('Origin');
    const allowed = !origin || originList.has(origin);
    const headers = {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Vary: 'Origin',
      ...(origin && allowed ? { 'Access-Control-Allow-Origin': origin } : {}),
    };
    const json = (value, status = 200) => new Response(JSON.stringify(value), { headers, status });
    if (!allowed) return json({ error: 'origin' }, 403);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
      ...headers, 'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
    } });
    if (request.method !== 'POST') return json({ error: 'action' }, 405);
    if (!url || !serviceKey || !publicKey) return json({ error: 'unavailable' }, 503);

    try {
      const isIngest = request.headers.has('X-Monitor-Ingest-Key');
      const subject = isIngest ? null : await who(request);
      let input;
      try { input = JSON.parse(new TextDecoder().decode(await limitedBytes(request.body, isIngest ? undefined : 16_384))); }
      catch { throw new RequestError('input'); }
      check(input && typeof input === 'object' && !Array.isArray(input));
      if (isIngest) {
        check(input.action === 'ingest', 'action');
        return json(await ingest(request, input));
      }
      return json(await dispatch(subject, input.action, input, request.signal));
    } catch (error) {
      if (error instanceof UbidotsError) {
        const status = {
          ubidots_device: 404, ubidots_credentials: 401, ubidots_ambiguous: 409,
          ubidots_changed: 409, ubidots_wait: 409, ubidots_unconfirmed: 422,
          ubidots_permission: 403, ubidots_rate: 429,
        }[error.code] ?? 502;
        return json({ error: error.code, retryAfter: error.retryAfter }, status);
      }
      const code = error instanceof RequestError ? error.code : 'unavailable';
      return json({ error: code }, errorStatus[code] ?? 503);
    }
  };
}

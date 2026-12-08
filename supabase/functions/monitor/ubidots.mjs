import { limitedBytes, validValue } from './codec.mjs';
import { decryptToken } from './security.mjs';
import { detectUbidotsDevice, devicePath, UbidotsError, ubidotsVariables, valuesPath } from './ubidots-detection.mjs';

export { UbidotsError } from './ubidots-detection.mjs';

const origin = 'https://industrial.api.ubidots.com';
const day = 86_400_000;
const overlap = 120_000;
const pageSize = 30;
const seriesReadBudget = 36;
const historySpans = [day, 3_600_000, 300_000];
const historyCooldown = 6 * 3_600_000;
const numericLexeme = Symbol();
const seriesProblems = new Set(['ubidots_permission', 'ubidots_not_found', 'ubidots_data', 'ubidots_conflict', 'conflict']);

function retryDelay(value) {
  if (!value) return 60;
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  return Number.isFinite(seconds) ? Math.min(86400, Math.max(2, seconds)) : 60;
}

function wait(milliseconds, signal) {
  if (!signal) return new Promise(resolve => setTimeout(resolve, milliseconds));
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    function onAbort() {
      clearTimeout(timeout);
      reject(signal.reason);
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function client(fetcher, token, spacing, signal) {
  let last = 0;
  let canRetry = true;
  return async function read(path, query = {}, probe = false) {
    for (;;) {
      let response;
      try {
        signal?.throwIfAborted();
        const delay = last + spacing - Date.now();
        if (delay > 0) await wait(delay, signal);
        last = Date.now();
        const timeout = AbortSignal.timeout(7000);
        response = await fetcher(origin + path + '?' + new URLSearchParams(query), {
          headers: { 'X-Auth-Token': token, Accept: 'application/json' },
          redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (response.status >= 500) {
          await response.body?.cancel();
          response = undefined;
        }
      } catch {
        if (signal?.aborted) throw new UbidotsError('ubidots_connection');
      }
      if (!response) {
        if (!probe || !canRetry) break;
        canRetry = false;
        continue;
      }

      if (response.ok) {
        try {
          const raw = new TextDecoder('utf-8', { fatal: true }).decode(await limitedBytes(response.body, 262_144));
          const body = JSON.parse(raw, (key, value, context) => {
            if (key !== 'value' || typeof value !== 'number') return value;
            // Preserve the provider's numeric lexeme before JavaScript can round it.
            if (!context?.source) throw new Error('JSON source unavailable');
            return { [numericLexeme]: context.source };
          });
          return probe ? { status: response.status, body } : body;
        } catch (error) {
          if (signal?.aborted || ['AbortError', 'TimeoutError'].includes(error.name)) throw new UbidotsError('ubidots_connection');
          throw new UbidotsError('ubidots_data');
        }
      }

      if (response.status === 403 && 'start' in query) {
        let code;
        try {
          const raw = new TextDecoder().decode(await limitedBytes(response.body, 8192));
          code = JSON.parse(raw)?.code;
        } catch { /* Some rejections have no structured response. */ }
        if (String(code) === '403003') throw new UbidotsError('ubidots_range_rejected');
      }
      await response.body?.cancel().catch(() => {});
      if ([420, 429].includes(response.status)) throw new UbidotsError('ubidots_rate', retryDelay(response.headers.get('Retry-After')));
      if (probe && [401, 403, 404].includes(response.status)) return { status: response.status, body: null };
      if (response.status === 404) throw new UbidotsError('ubidots_not_found');
      if (response.status === 401) throw new UbidotsError('ubidots_credentials');
      if (response.status === 403) throw new UbidotsError('ubidots_permission');
      break;
    }
    throw new UbidotsError('ubidots_connection');
  };
}

function pageRows(body, variable, start, end) {
  if (!Array.isArray(body?.results) || body.results.length > pageSize) throw new UbidotsError('ubidots_data');
  let last = Infinity;
  const rows = new Map();
  for (const dot of body.results) {
    const time = dot?.timestamp;
    const value = dot?.value?.[numericLexeme];
    if (!Number.isSafeInteger(time) || time < start || time > end || time > last
      || typeof value !== 'string' || !validValue(value) || !Number.isFinite(Number(value))
      || (variable === 'beat' && !/^(?:-?0|1)(?:\.0+)?(?:[eE][+-]?0+)?$/.test(value))) {
      throw new UbidotsError('ubidots_data');
    }
    if (rows.has(time) && rows.get(time) !== value) throw new UbidotsError('ubidots_conflict');
    rows.set(time, value);
    last = time;
  }
  // Keep the boundary millisecond for the next page; it might have other dots.
  if (body.next && !Number.isFinite(last)) throw new UbidotsError('ubidots_conflict');
  return {
    end: body.next ? last : null,
    stalled: Boolean(body.next && rows.size === 1),
    rows: Array.from(rows, ([stamp, value]) => ({ variable, timestamp: String(BigInt(stamp) * 1000n), value })).reverse(),
  };
}

async function recentRows(read, path, variable, currentTime) {
  let body;
  try {
    body = await read(path, { page_size: pageSize });
  } catch (error) {
    if (error.code !== 'ubidots_permission') throw error;
    body = await read(path, { page_size: 1 });
    if (body?.results?.length > 1) throw new UbidotsError('ubidots_data');
  }
  // Recent reads can import observations without marking any date range as covered.
  const { rows } = pageRows({ results: body?.results }, variable, 0, Number.MAX_SAFE_INTEGER);
  return {
    rows: rows.filter(row => BigInt(row.timestamp) <= BigInt(currentTime) * 1000n),
    count: body.results.length,
  };
}

async function recoverHistory(read, path, variable, cursor, currentTime, limit) {
  if (cursor.historyRetryAt > currentTime) return { issue: 'ubidots_recent_only' };
  const high = cursor.high ?? currentTime;
  const end = cursor.end ?? high;
  const floor = Math.max(0, high - 31 * day, (cursor.completed ?? 0) - overlap);
  const span = historySpans.includes(cursor.historySpan) ? cursor.historySpan : historySpans[0];
  const start = cursor.windowStart ?? Math.max(floor, end - span + 1);
  const next = { completed: cursor.completed ?? 0, high, end, historySpan: span };
  let page;
  try {
    page = pageRows(await read(path, { start, end, page_size: limit }), variable, start, end);
  } catch (error) {
    const rejectedRange = ['ubidots_range_rejected', 'ubidots_permission'].includes(error.code);
    const narrower = rejectedRange && historySpans.find(width => width < span && width < end - start + 1);
    if (narrower) return { cursor: { ...next, historySpan: narrower }, issue: 'ubidots_history_pending' };
    if (rejectedRange || ['ubidots_credentials', 'ubidots_not_found'].includes(error.code)) {
      return { cursor: { ...next, historyRetryAt: currentTime + historyCooldown }, issue: 'ubidots_recent_only' };
    }
    throw error;
  }

  if (page.stalled) return { rows: page.rows, cursor: { ...next, windowStart: start,
    historyRetryAt: currentTime + historyCooldown }, issue: 'ubidots_recent_only' };
  if (page.end !== null) return { rows: page.rows, cursor: { ...next, end: page.end, windowStart: start }, issue: 'ubidots_history_pending' };
  if (start > floor) return { rows: page.rows, cursor: { ...next, end: start - 1 }, issue: 'ubidots_history_pending' };
  return { rows: page.rows, cursor: { completed: high, historySpan: span } };
}

export function createUbidots(fetcher, rpc, secret, { spacing = 1100, now = Date.now } = {}) {
  async function identify(token, requestSignal) {
    const deadline = AbortSignal.timeout(35_000);
    const signal = requestSignal ? AbortSignal.any([deadline, requestSignal]) : deadline;
    const read = client(fetcher, token, spacing, signal);
    const match = await detectUbidotsDevice((path, query) => read(path, query, true),
      (results, variable) => pageRows({ results }, variable, 0, Number.MAX_SAFE_INTEGER));
    if (signal.aborted) throw new UbidotsError('ubidots_connection');
    return match;
  }

  return {
    async connect(subject, input, requestSignal) {
      const { label: source, externalId, state } = await identify(input.token, requestSignal);
      try {
        // The first sync may start as soon as the new association is returned.
        if (spacing) await wait(spacing, requestSignal);
      } catch {
        throw new UbidotsError('ubidots_connection');
      }
      if (requestSignal?.aborted) throw new UbidotsError('ubidots_connection');
      const result = await rpc(subject, 'connect', { ...input.credentials, device: input.device,
        name: input.name, source, externalId });
      return { ...result, label: source, state };
    },

    async validate(subject, device, requestSignal) {
      const claim = await rpc(subject, 'claim', { device });
      if (!claim.lease) throw new UbidotsError('ubidots_wait', claim.retryAfter);
      let retryAfter = 60;
      try {
        const token = await decryptToken(claim.encrypted, subject, secret);
        const { label, state } = await identify(token, requestSignal);
        if (label !== claim.label) throw new UbidotsError('ubidots_changed');
        return { label, state };
      } catch (error) {
        retryAfter = Math.max(retryAfter, error.retryAfter ?? 0);
        throw error;
      } finally {
        await rpc(subject, 'finish', { device, lease: claim.lease, retryAfter });
      }
    },

    async sync(subject, device, snapshot) {
      const claim = await rpc(subject, 'claim', { device, snapshot });
      if (!claim.lease) return { skipped: true, retryAfter: claim.retryAfter, rows: claim.rows };
      const lease = claim.lease;
      const result = { rows: [], pending: false, retryAfter: 60, issues: [] };
      const saved = new Map();
      function addRows(rows) {
        for (const row of rows) saved.set(row.variable + ':' + row.timestamp, row);
      }
      async function commit(variable, cursor, rows = []) {
        const response = await rpc(subject, 'commit', { device, lease, variable, cursor,
          fingerprint: claim.fingerprint, rows });
        addRows(response.rows);
      }
      addRows(claim.rows);
      let currentVariable;
      try {
        const token = await decryptToken(claim.encrypted, subject, secret);
        const read = client(fetcher, token, spacing, AbortSignal.timeout(38_000));
        const readable = [];
        for (const variable of ubidotsVariables) {
          currentVariable = variable;
          const cursor = claim.cursors[variable] ?? {};
          try {
            const { rows, count } = await recentRows(read, valuesPath(claim.label, variable), variable, now());
            if (rows.length) await commit(variable, cursor, rows);
            readable.push({ variable, limit: Math.min(pageSize, seriesReadBudget - count) });
          } catch (error) {
            if (!seriesProblems.has(error.code)) throw error;
            result.issues.push({ variable, code: error.code });
            if (error.code !== 'ubidots_not_found') result.problem ??= error.code;
          }
        }
        currentVariable = null;
        if (!readable.length && !result.problem && result.issues.length === ubidotsVariables.length) {
          const { body } = await read(devicePath(claim.label), {}, true);
          if (typeof body?.id === 'string' && body.id.trim() && body.label === claim.label && body.variablesNumber === 0) {
            result.issues = [{ code: 'ubidots_variables_pending' }];
          } else {
            result.problem = 'ubidots_not_found';
          }
        }
        for (const { variable, limit } of readable) {
          const cursor = claim.cursors[variable] ?? {};
          try {
            const history = await recoverHistory(read, valuesPath(claim.label, variable), variable, cursor, now(), limit);
            if (history.cursor) await commit(variable, history.cursor, history.rows);
            if (!history.issue) continue;
            result.issues.push({ variable, code: history.issue });
            result.pending = true;
          } catch (error) {
            if (!(error instanceof UbidotsError) && !seriesProblems.has(error.code)) throw error;
            result.pending = true;
            result.issues.push({ variable, code: 'ubidots_history_pending' });
            if (['ubidots_rate', 'ubidots_connection'].includes(error.code)) {
              result.retryAfter = Math.max(result.retryAfter, error.retryAfter ?? 0);
              break;
            }
          }
        }
      } catch (error) {
        if (!(error instanceof UbidotsError)) throw error;
        result.problem = error.code;
        result.issues.push({ variable: currentVariable, code: error.code });
        result.retryAfter = Math.max(result.retryAfter, error.retryAfter ?? 0);
      } finally {
        await rpc(subject, 'finish', { device, lease, retryAfter: result.retryAfter });
      }
      result.rows = [...saved.values()];
      return result;
    },
  };
}

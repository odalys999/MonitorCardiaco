import { limitedBytes, validValue } from './codec.mjs';
import { decryptToken } from './security.mjs';
import { detectUbidotsDevice, devicePath, UbidotsError, ubidotsVariables, valuesPath } from './ubidots-detection.mjs';

export { UbidotsError } from './ubidots-detection.mjs';

const origin = 'https://industrial.api.ubidots.com';
const day = 86_400_000;
const overlap = 120_000;
const pageSize = 30;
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
  if (body.next && (rows.size < 2 || !Number.isFinite(last))) throw new UbidotsError('ubidots_conflict');
  if (body.next) rows.delete(last);
  return {
    end: body.next ? last : null,
    rows: Array.from(rows, ([stamp, value]) => ({ variable, timestamp: String(BigInt(stamp) * 1000n), value })).reverse(),
  };
}

async function syncPage(read, path, variable, start, end, currentTime) {
  let body;
  try {
    body = await read(path, { start, end, page_size: pageSize });
  } catch (error) {
    if (error.code !== 'ubidots_permission') throw error;
    try {
      body = await read(path, { page_size: pageSize });
    } catch (recentError) {
      if (recentError.code !== 'ubidots_permission') throw recentError;
      body = await read(path, { page_size: 1 });
      if (body?.results?.length > 1) throw new UbidotsError('ubidots_data');
    }

    // Only actual recent observations can be stored. They cannot certify coverage of the historical range.
    const { rows } = pageRows({ results: body?.results }, variable, 0, Number.MAX_SAFE_INTEGER);
    return { rows: rows.filter(row => BigInt(row.timestamp) <= BigInt(currentTime) * 1000n), recentOnly: true };
  }
  return pageRows(body, variable, start, end);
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
      const result = { rows: claim.rows, pending: false, retryAfter: 60, issues: [] };
      let currentVariable;
      let readable = false;
      try {
        const token = await decryptToken(claim.encrypted, subject, secret);
        const read = client(fetcher, token, spacing);
        for (const variable of ubidotsVariables) {
          currentVariable = variable;
          const cursor = claim.cursors[variable] ?? {};
          const currentTime = now();
          const high = cursor.high ?? currentTime;
          const start = Math.max(0, high - 31 * day, (cursor.completed ?? 0) - overlap);
          const end = cursor.end ?? high;
          try {
            const page = await syncPage(read, valuesPath(claim.label, variable), variable, start, end, currentTime);
            const next = page.recentOnly ? cursor : page.end === null ? { completed: high }
              : { completed: cursor.completed ?? 0, high, end: page.end };
            if (page.rows.length || !page.recentOnly) {
              const { rows } = await rpc(subject, 'commit', { device, lease, variable, cursor: next,
                fingerprint: claim.fingerprint, rows: page.rows });
              result.rows.push(...rows);
            }
            if (page.recentOnly) result.issues.push({ variable, code: 'ubidots_recent_only' });
            readable = true;
            result.pending ||= page.recentOnly || page.end !== null;
          } catch (error) {
            if (!seriesProblems.has(error.code)) throw error;
            result.issues.push({ variable, code: error.code });
            if (error.code !== 'ubidots_not_found') result.problem ??= error.code;
          }
        }
        currentVariable = null;
        if (!readable && !result.problem && result.issues.length === ubidotsVariables.length) {
          const { body } = await read(devicePath(claim.label), {}, true);
          if (typeof body?.id === 'string' && body.id.trim() && body.label === claim.label && body.variablesNumber === 0) {
            result.issues = [{ code: 'ubidots_variables_pending' }];
          } else {
            result.problem = 'ubidots_not_found';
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
      return result;
    },
  };
}

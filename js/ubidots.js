import { cloudMessage } from './cloud.js';

// Intervalo provisional entre rondas mientras la página está visible.
const interval = 60_000;
const staleAfter = 3 * interval;
export const isRecent = time => time != null && Date.now() - time <= staleAfter;

function syncDetail(issues = [], problem) {
  const groups = new Map();
  for (const { code, variable } of issues) {
    if (!groups.has(code)) groups.set(code, []);
    if (variable) groups.get(code).push(variable);
  }
  if (problem && !groups.has(problem)) groups.set(problem, []);
  return [...groups].map(([message, variables]) => {
    const summary = cloudMessage({ message });
    return variables.length ? variables.join(', ') + ' · ' + summary : summary;
  }).join(' ');
}

export function createUbidotsSync(cloud, devices) {
  let scope;
  let timer;
  let active = false;
  let suspended = 0;
  const retries = new Map();
  const observed = new Set();

  function stop() {
    clearTimeout(timer);
    scope?.abort();
    scope = null;
  }

  async function round(signal) {
    for (const { id, connected } of devices.list()) {
      if (signal.aborted || document.hidden || !navigator.onLine) return;
      if (!connected) continue;
      const retry = retries.get(id);
      if (retry?.until > Date.now()) continue;
      const first = !observed.has(id);
      if (first) devices.updateLive(id, 'Conectando');
      try {
        const result = await cloud.call('sync-ubidots', { device: id, snapshot: first }, signal);
        if (signal.aborted) return;
        observed.add(id);
        if (result.skipped) {
          if (first) devices.updateLive(id, last => last === null ? 'Esperando datos' : (isRecent(last) ? 'Conectado' : 'Sin actividad reciente'), result.rows);
          continue;
        }
        const detail = syncDetail(result.issues, result.problem);
        if (result.problem) {
          const invalid = result.problem === 'ubidots_credentials';
          const status = {
            ubidots_credentials: 'Credenciales inválidas',
            ubidots_permission: 'Acceso rechazado',
            ubidots_not_found: 'Mediciones no disponibles',
          }[result.problem] ?? 'Error de conexión';
          devices.updateLive(id, status, result.rows, detail);
          const failures = (retry?.failures ?? 0) + 1;
          retries.set(id, { failures, until: Date.now() + Math.max((result.retryAfter ?? 0) * 1000,
            invalid ? 600_000 : Math.min(600_000, interval * 2 ** (failures - 1))) });
          continue;
        }
        retries.delete(id);
        devices.updateLive(id, (last, previous) => {
          if (last === null) return 'Esperando datos';
          if (!isRecent(last)) return 'Sin actividad reciente';
          return previous === null || last > previous ? 'Recibiendo datos' : 'Conectado';
        }, result.rows, detail);
      } catch (error) {
        if (signal.aborted) return;
        devices.updateLive(id, 'Error de conexión', [], cloudMessage(error));
        const failures = (retry?.failures ?? 0) + 1;
        retries.set(id, { failures, until: Date.now() + Math.min(600_000, interval * 2 ** (failures - 1)) });
      }
    }
  }

  function start() {
    if (scope || !active || suspended || document.hidden || !navigator.onLine) return;
    const controller = new AbortController();
    scope = controller;
    function run() {
      void round(controller.signal).finally(() => {
        if (!controller.signal.aborted) timer = setTimeout(run, interval);
      });
    }
    run();
  }

  function updateVisibility() {
    if (document.hidden || !navigator.onLine) stop();
    else start();
  }
  document.addEventListener('visibilitychange', updateVisibility);
  window.addEventListener('online', updateVisibility);
  window.addEventListener('offline', () => {
    stop();
    observed.clear();
    if (active) for (const { id, connected } of devices.list()) {
      if (connected) devices.updateLive(id, 'Error de conexión');
    }
  });

  return {
    suspend() {
      suspended++;
      stop();
      return () => {
        suspended--;
        start();
      };
    },
    setActive(enabled) {
      active = enabled;
      if (!active) {
        stop();
        retries.clear();
        observed.clear();
      } else {
        start();
      }
    },
  };
}

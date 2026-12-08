import { supabaseConfig } from './supabase-config.js';

const messages = {
  authentication: 'Inicia sesión de nuevo.',
  password: 'La contraseña de eliminación es incorrecta.',
  admin: 'La operación requiere una cuenta administradora.',
  busy: 'Hay una eliminación pendiente. Reanúdala desde Almacenamiento.',
  stale: 'Los datos cambiaron. Vuelve a cargar la consulta o generar el resumen.',
  rate: 'Se alcanzó el límite de intentos. Espera 15 minutos.',
  job: 'La operación ya no está disponible. Genera un nuevo resumen.',
  integrity: 'El bloque histórico no superó la verificación de integridad.',
  storage_configuration: 'Operación de archivo suspendida. Revisa la configuración de acceso de Storage.',
  token_duplicate: 'Este token ya está asociado a otro dispositivo.',
  source_locked: 'Este dispositivo ya tiene historial. Registra otro dispositivo para cambiar su origen.',
  device: 'El dispositivo ya no está disponible.',
  input: 'Revisa los datos ingresados.',
  origin: 'El origen de esta página no está autorizado en Supabase.',
  unavailable: 'No se pudo completar la solicitud a Supabase.',
};

export function cloudMessage(error) {
  return messages[error?.message] ?? error?.userMessage ?? messages.unavailable;
}

export function createCloudClient(settings = supabaseConfig) {
  const configured = /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(settings.url)
    && /^(sb_publishable_[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_.-]+)$/.test(settings.publishableKey)
    && (!settings.publishableKey.startsWith('eyJ') || isLegacyAnon(settings.publishableKey));
  const base = settings.url.replace(/\/$/, '');
  const apiHeaders = { apikey: settings.publishableKey, 'Content-Type': 'application/json' };
  let session = null;
  let refreshTask = null;
  let generation = 0;

  function isLegacyAnon(token) {
    try {
      return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).role === 'anon';
    } catch {
      return false;
    }
  }

  async function auth(grant, payload) {
    const response = await fetch(base + '/auth/v1/token?grant_type=' + grant, {
      method: 'POST', headers: apiHeaders, body: JSON.stringify(payload), cache: 'no-store',
    });
    if (!response.ok) throw new Error(response.status >= 500 ? 'unavailable' : 'authentication');
    const data = await response.json();
    return { access: data.access_token, refresh: data.refresh_token, expires: Date.now() + data.expires_in * 1000 };
  }

  return {
    configured,
    get signedIn() { return Boolean(session); },
    async signIn(email, password) {
      if (!configured) throw new Error('unavailable');
      const request = ++generation;
      const next = await auth('password', { email, password });
      if (generation !== request) throw new Error('authentication');
      session = next;
    },
    async signOut() {
      const access = session?.access;
      generation++;
      session = null;
      refreshTask = null;
      if (access) await fetch(base + '/auth/v1/logout?scope=local', {
        method: 'POST', headers: { ...apiHeaders, Authorization: 'Bearer ' + access }, cache: 'no-store',
      }).catch(() => {});
    },
    async call(action, input = {}, signal) {
      if (!session) throw new Error('authentication');
      const request = generation;
      if (session.expires - Date.now() < 30_000) {
        if (!refreshTask) {
          const pending = auth('refresh_token', { refresh_token: session.refresh }).finally(() => {
            if (refreshTask === pending) refreshTask = null;
          });
          refreshTask = pending;
        }
        const next = await refreshTask;
        if (request !== generation) throw new Error('authentication');
        session = next;
      }
      if (request !== generation) throw new Error('authentication');
      const response = await fetch(base + '/functions/v1/monitor', {
        method: 'POST', cache: 'no-store', signal,
        headers: { ...apiHeaders, Authorization: 'Bearer ' + session.access },
        body: JSON.stringify({ action, ...input }),
      });
      const result = await response.json().catch(() => ({}));
      if (request !== generation) throw new Error('authentication');
      if (!response.ok) throw new Error(result.error ?? 'unavailable');
      return result;
    },
  };
}

import { AuthClient, isAuthRetryableFetchError } from '../assets/vendor/supabase-auth-2.120.0.js';
import { supabaseConfig } from './supabase-config.js';

const messages = {
  authentication: 'Inicia sesión de nuevo.',
  password: 'La contraseña de eliminación es incorrecta.',
  admin: 'La operación requiere una cuenta administradora.',
  busy: 'Hay una eliminación pendiente. Reanúdala desde Administrar datos.',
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
  ubidots_device: 'El token no permitió identificar ninguno de los medidores configurados.',
  ubidots_credentials: 'Ubidots rechazó la autenticación (HTTP 401).',
  ubidots_permission: 'Ubidots rechazó la consulta (HTTP 403). Revisa la validez del token y su permiso de lectura.',
  ubidots_not_found: 'Ubidots no encontró el dispositivo o la variable solicitada (HTTP 404).',
  ubidots_recent_only: 'La lectura reciente funciona. El historial sigue pendiente y se volverá a intentar más tarde.',
  ubidots_history_pending: 'La recuperación del historial sigue pendiente.',
  ubidots_variables_pending: 'El medidor está identificado. Todavía no tiene variables en Ubidots.',
  ubidots_ambiguous: 'El token permite acceder a varios medidores. Usa un token individual con lectura de un solo medidor.',
  ubidots_unconfirmed: 'Ubidots no devolvió evidencia suficiente para identificar un solo medidor con este token.',
  ubidots_changed: 'El token guardado identifica ahora a otro medidor. Revisa las credenciales desde Editar dispositivo.',
  ubidots_wait: 'El medidor está sincronizando datos. Vuelve a intentar la validación más tarde.',
  ubidots_connection: 'No se pudo conectar con Ubidots. Intenta de nuevo más tarde.',
  ubidots_rate: 'Se alcanzó el límite de solicitudes de Ubidots. Espera antes de volver a intentar.',
  ubidots_data: 'Ubidots devolvió datos en un formato inesperado.',
  ubidots_conflict: 'Ubidots devolvió valores distintos para la misma variable y marca de tiempo.',
  ubidots_duplicate: 'Este dispositivo de Ubidots ya está conectado a la cuenta.',
  unavailable: 'No se pudo completar la solicitud a Supabase.',
};

export function cloudMessage(error) {
  return messages[error?.message] ?? error?.userMessage ?? messages.unavailable;
}

function jwtClaims(token) {
  try {
    return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
  } catch {
    return {};
  }
}

function sessionIdentity(session) {
  const { sub, session_id } = jwtClaims(session?.access_token ?? '');
  return typeof sub === 'string' && typeof session_id === 'string' ? sub + ':' + session_id : null;
}

export function createCloudClient(settings = supabaseConfig) {
  const configured = /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(settings.url)
    && (/^sb_publishable_[A-Za-z0-9_-]+$/.test(settings.publishableKey)
      || jwtClaims(settings.publishableKey).role === 'anon');
  const base = settings.url.replace(/\/$/, '');
  const apiHeaders = { apikey: settings.publishableKey, 'Content-Type': 'application/json' };
  const storageKey = configured ? 'monitor-cardiaco.auth.' + new URL(base).hostname : '';
  const profile = new Map();
  const auth = configured ? new AuthClient({
    url: base + '/auth/v1',
    headers: { apikey: settings.publishableKey },
    storageKey,
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: false,
    userStorage: {
      getItem: key => profile.get(key) ?? null,
      setItem: (key, value) => { profile.set(key, value); },
      removeItem: key => { profile.delete(key); },
    },
  }) : null;

  let identity = null;
  let accountEmail = '';
  let status = configured ? 'checking' : 'signed-out';
  let requestScope = new AbortController();
  let notify = () => {};
  let logout = null;

  function setAuthState(session, nextStatus = 'signed-out', force = false) {
    const nextIdentity = sessionIdentity(session);
    const next = nextIdentity ? 'signed-in' : nextStatus;
    if (nextIdentity === identity && next === status && !force) return;
    if (nextIdentity !== identity || next !== status) {
      requestScope.abort();
      requestScope = new AbortController();
    }
    identity = nextIdentity;
    const email = jwtClaims(session?.access_token ?? '').email;
    accountEmail = identity && typeof email === 'string' ? email : '';
    status = next;
    if (!identity) profile.clear();
    notify(status);
  }

  async function restore(force = false) {
    if (!auth || logout) return;
    const scope = requestScope;
    const { data, error } = await auth.getSession();
    if (scope.signal.aborted || logout) return;
    if (error && isAuthRetryableFetchError(error)) {
      setAuthState(null, 'unavailable', force);
    } else {
      setAuthState(data.session, 'signed-out', force);
    }
  }

  auth?.onAuthStateChange((event, session) => {
    if (event === 'INITIAL_SESSION' || logout) return;
    setAuthState(session);
  });

  if (auth) {
    window.addEventListener('storage', event => {
      if (event.storageArea !== window.localStorage || (event.key !== storageKey && event.key !== null)) return;
      // Browser storage events also synchronize browsers without BroadcastChannel.
      if (!event.newValue) setAuthState(null);
      else void restore();
    });
  }

  const client = {
    configured,
    get signedIn() { return identity !== null; },
    get accountEmail() { return accountEmail; },
    start(listener) {
      notify = listener;
      notify(status);
      void restore();
    },
    retry() { return restore(true); },
    async signIn(email, password) {
      if (!auth) throw new Error('unavailable');
      if (logout) await logout;
      const { data, error } = await auth.signInWithPassword({ email, password });
      if (error) throw new Error(isAuthRetryableFetchError(error) ? 'unavailable' : 'authentication');
      setAuthState(data.session);
    },
    signOut() {
      if (!auth) return Promise.resolve();
      if (!logout) {
        logout = auth.signOut({ scope: 'local' }).finally(() => { logout = null; });
        setAuthState(null);
      }
      return logout;
    },
    async call(action, input = {}, signal) {
      if (!identity) throw new Error('authentication');
      const scope = requestScope;
      const { data, error } = await auth.getSession();
      if (scope.signal.aborted) throw new Error('authentication');
      if (error && isAuthRetryableFetchError(error)) throw new Error('unavailable');
      if (sessionIdentity(data.session) !== identity) {
        setAuthState(data.session);
        throw new Error('authentication');
      }
      const response = await fetch(base + '/functions/v1/monitor', {
        method: 'POST', cache: 'no-store', signal: signal ?? scope.signal,
        headers: { ...apiHeaders, Authorization: 'Bearer ' + data.session.access_token },
        body: JSON.stringify({ action, ...input }),
      });
      const result = await response.json().catch(() => ({}));
      if (scope.signal.aborted) throw new Error('authentication');
      if (response.status === 401 && result.error === 'authentication') {
        // Supabase clears the device locally even if it cannot revoke it over the network.
        void client.signOut().catch(() => {});
      }
      if (!response.ok) {
        const error = new Error(result.error ?? 'unavailable');
        if (Number.isInteger(result.retryAfter)) error.retryAfter = result.retryAfter;
        throw error;
      }
      return result;
    },
  };
  return client;
}

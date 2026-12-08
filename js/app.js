import { createCloudClient, cloudMessage } from './cloud.js';
import { createDeviceStore } from './devices.js';
import { initializeHistory } from './history.js';
import { initializeMonitor } from './monitor.js';
import { initializeSettings } from './settings.js';
import { renderStorage } from './storage-view.js';
import { initializeTheme } from './theme.js';
import { createUbidotsSync } from './ubidots.js';

const devices = createDeviceStore();
const cloud = createCloudClient();
const persistence = document.querySelector('#device-persistence');
const offlineDescription = persistence.textContent;
let sessionRevision = 0;
let sessionStatus = cloud.configured ? 'checking' : 'signed-out';
let dataRevision;
const theme = initializeTheme(document.querySelector('#appearance'), mode => {
  if (sessionStatus === 'signed-in') void cloud.call('theme', { theme: mode }).catch(error => storage.showMessage(error));
});

const history = initializeHistory(cloud, devices);
const storage = renderStorage(cloud, refreshSession, () => theme.reset());
const sync = createUbidotsSync(cloud, devices);

function applySession(data, status) {
  const refreshData = data?.revision !== dataRevision;
  dataRevision = data?.revision;
  sessionStatus = status;
  if (!data || refreshData) sync.setActive(false);
  devices.loadCloud(data?.devices ?? [], data?.ubidots, refreshData);
  persistence.textContent = data
    ? 'Las mediciones de todos los dispositivos conectados se guardan en Supabase mientras esta página está visible. Al volver se recuperan los datos que Ubidots aún conserve.'
    : offlineDescription;
  storage.setSession(data, status);
  history.setSession(data, status);
  settings.setOnline(status === 'signed-in');
  sync.setActive(status === 'signed-in');
}

async function refreshSession(restoreTheme = false) {
  const revision = sessionRevision;
  if (!cloud.signedIn) return;
  const data = await cloud.call('session');
  if (revision !== sessionRevision) return;
  if (restoreTheme) {
    if (data.theme) theme.set(data.theme);
    else theme.reset();
  }
  applySession(data, 'signed-in');
}

initializeMonitor(devices);
const settings = initializeSettings(devices, saveDevice, validateDevice);

async function deviceRequest(action, input, signal) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, 42_000);
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    return await cloud.call(action, input, controller.signal);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

async function saveDevice({ id, name, token }, signal, progress) {
  if (sessionStatus === 'signed-out') return { message: devices.save({ id, name }) };
  if (sessionStatus !== 'signed-in') return { message: 'Espera a que termine la verificación de la sesión.' };
  const resume = token ? sync.suspend() : null;
  try {
    if (token) progress('Identificando dispositivo…');
    const { device, label, state } = await deviceRequest(token ? 'connect-ubidots' : 'rename-device',
      { device: id, name, token }, signal);
    if (signal.aborted) return {};
    if (token) progress('Verificando conexión…');
    await refreshSession();
    if (!signal.aborted) {
      devices.select(device);
      if (state) devices.updateLive(device, state === 'waiting' ? 'Esperando datos' : 'Conectado');
    }
    return { label };
  } catch (error) {
    return { message: cloudMessage(error) };
  } finally {
    resume?.();
  }
}

async function validateDevice(device, signal, progress) {
  const resume = sync.suspend();
  const verify = () => deviceRequest('validate-ubidots', { device }, signal);
  try {
    progress('Verificando conexión…');
    try {
      return await verify();
    } catch (error) {
      if (error.message !== 'ubidots_wait' || !(error.retryAfter >= 1 && error.retryAfter <= 60)) throw error;
      progress('Esperando a que termine la sincronización…');
      await new Promise(resolve => {
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', cancel);
          resolve();
        }, error.retryAfter * 1000);
        function cancel() { clearTimeout(timer); resolve(); }
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
      });
      if (signal.aborted) return {};
      progress('Verificando conexión…');
      return await verify();
    }
  } catch (error) {
    return { message: cloudMessage(error) };
  } finally {
    resume();
  }
}

cloud.start(status => {
  const revision = ++sessionRevision;
  settings.resetDeviceForm();
  applySession(null, status === 'signed-in' ? 'checking' : status);
  if (status !== 'signed-in') return;

  // Leave the SDK's notification callback before making another Auth call.
  setTimeout(async () => {
    if (revision !== sessionRevision) return;
    try { await refreshSession(true); }
    catch (error) {
      if (revision !== sessionRevision) return;
      applySession(null, 'unavailable');
      storage.showMessage(error);
    }
  }, 0);
});

window.addEventListener('online', () => {
  if (sessionStatus === 'unavailable') void cloud.retry();
});

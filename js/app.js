import { createCloudClient, cloudMessage } from './cloud.js';
import { createDeviceStore } from './devices.js';
import { initializeHistory } from './history.js';
import { initializeMonitor } from './monitor.js';
import { initializeSettings } from './settings.js';
import { renderStorage } from './storage-view.js';
import { initializeTheme } from './theme.js';

const devices = createDeviceStore();
const cloud = createCloudClient();
const persistence = document.querySelector('#device-persistence');
const offlineDescription = persistence.textContent;
let sessionRevision = 0;
let sessionStatus = cloud.configured ? 'checking' : 'signed-out';
const theme = initializeTheme(document.querySelector('#appearance'), mode => {
  if (sessionStatus === 'signed-in') void cloud.call('theme', { theme: mode }).catch(error => storage.showMessage(error));
});

const history = initializeHistory(cloud, devices);
const storage = renderStorage(cloud, refreshSession, () => theme.reset());

function applySession(data, status) {
  sessionStatus = status;
  devices.loadCloud(data?.devices ?? []);
  persistence.textContent = data
    ? 'Las configuraciones de esta cuenta se guardan en Supabase. La conexión con Ubidots aún no está disponible.'
    : offlineDescription;
  storage.setSession(data, status);
  history.setSession(data, status);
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
const settings = initializeSettings(devices, async input => {
  if (sessionStatus === 'signed-out') return devices.save(input);
  if (sessionStatus !== 'signed-in') return 'Espera a que termine la verificación de la sesión.';
  try {
    const { device } = await cloud.call('save-device', { ...input, device: input.id });
    await refreshSession();
    devices.select(device);
    return '';
  } catch (error) {
    return cloudMessage(error);
  }
});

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

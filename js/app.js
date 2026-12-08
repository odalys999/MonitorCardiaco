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
const theme = initializeTheme(document.querySelector('#appearance'), mode => {
  if (cloud.signedIn) void cloud.call('theme', { theme: mode }).catch(error => storage.showMessage(error));
});

const history = initializeHistory(cloud, devices);
const storage = renderStorage(cloud, refreshSession, () => theme.reset());

async function refreshSession(restoreTheme = false) {
  const session = cloud.signedIn ? await cloud.call('session') : null;
  devices.loadCloud(session?.devices ?? []);
  persistence.textContent = session
    ? 'Las configuraciones de esta cuenta se guardan en Supabase. La conexión con Ubidots aún no está disponible.'
    : offlineDescription;
  if (restoreTheme) {
    if (session?.theme) theme.set(session.theme);
    else theme.reset();
  }
  storage.setSession(session);
  history.setSession(session);
}

initializeMonitor(devices);
initializeSettings(devices, async input => {
  if (!cloud.signedIn) return devices.save(input);
  try {
    const { device } = await cloud.call('save-device', { ...input, device: input.id });
    await refreshSession();
    devices.select(device);
    return '';
  } catch (error) {
    return cloudMessage(error);
  }
});

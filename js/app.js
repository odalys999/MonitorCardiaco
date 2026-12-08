import { createDeviceStore } from './devices.js';
import { initializeMonitor } from './monitor.js';
import { initializeSettings } from './settings.js';
import { initializeTheme } from './theme.js';

const devices = createDeviceStore();

initializeTheme(document.querySelector('#appearance'));
initializeMonitor(devices);
initializeSettings(devices);

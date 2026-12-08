// The initial state represents the absence of device measurements.
const waitingState = {
  bpm: '--',
  status: 'Esperando datos',
  updated: 'Sin datos',
  device: 'Sin identificar',
  platform: 'Sin configurar',
};

export function initializeMonitor() {
  for (const field of document.querySelectorAll('[data-monitor]')) {
    field.textContent = waitingState[field.dataset.monitor];
  }
}

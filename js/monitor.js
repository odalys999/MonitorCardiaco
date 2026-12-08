const dateFormat = new Intl.DateTimeFormat('es', { dateStyle: 'short', timeStyle: 'short' });

export function initializeMonitor(devices) {
  const fields = document.querySelectorAll('[data-monitor]');
  const section = document.querySelector('#device-readings');
  const list = document.querySelector('#device-reading-list');
  const template = document.querySelector('#device-reading-template');
  const trace = document.querySelector('#ppg-trace');
  const statusAreas = document.querySelectorAll('.topbar, .monitor');

  function render() {
    const device = devices.selected();
    const state = {
      bpm: '--',
      status: device?.status ?? 'Esperando datos',
      updated: device?.updatedAt != null ? dateFormat.format(device.updatedAt) : 'Sin datos',
      device: device?.name ?? 'Sin identificar',
      platform: device ? 'Configurado' : 'Sin configurar',
    };

    for (const field of fields) {
      field.textContent = state[field.dataset.monitor];
    }

    // The generic variables have no BPM or PPG mapping yet.
    trace.removeAttribute('points');
    for (const area of statusAreas) {
      area.dataset.receiving = state.status === 'Recibiendo datos';
    }

    const readings = device?.variables.map(variable => {
      const item = template.content.cloneNode(true);
      item.querySelector('dt').textContent = variable.label;
      item.querySelector('dd').textContent = variable.value ?? 'Sin datos';
      return item;
    }) ?? [];

    list.replaceChildren(...readings);
    section.hidden = !device;
  }

  devices.subscribe(render);
  render();
}

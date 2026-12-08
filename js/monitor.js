import { isRecent } from './ubidots.js';

const dateFormat = new Intl.DateTimeFormat('es', { dateStyle: 'short', timeStyle: 'medium' });

export function initializeMonitor(devices) {
  const fields = document.querySelectorAll('[data-monitor]');
  const section = document.querySelector('#device-readings');
  const list = document.querySelector('#device-reading-list');
  const template = document.querySelector('#device-reading-template');
  const trace = document.querySelector('#ppg-trace');
  const empty = document.querySelector('#ppg-empty');
  const note = document.querySelector('#ppg-note');
  const beatIndicator = document.querySelector('#beat-indicator');
  const statusAreas = document.querySelectorAll('.topbar, .monitor');

  function plot(samples) {
    empty.hidden = samples.length > 0;
    note.hidden = !empty.hidden;
    if (!samples.length) {
      trace.replaceChildren();
      return;
    }
    const first = samples[0].timestamp;
    const duration = samples.at(-1).timestamp - first;
    const scale = Math.max(...samples.map(sample => Math.abs(sample.value))) || 1;
    const values = samples.map(sample => sample.value / scale);
    const max = Math.max(...values);
    const min = Math.min(...values);
    trace.replaceChildren(...samples.map(({ timestamp, value }) => {
      const point = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      point.setAttribute('cx', duration ? 15 + 970 * (timestamp - first) / duration : 500);
      point.setAttribute('cy', max !== min ? 280 - 260 * (value / scale - min) / (max - min) : 150);
      point.setAttribute('r', 4);
      return point;
    }));
  }

  function render() {
    const device = devices.selected();
    const value = label => device?.variables.find(item => item.label === label)?.value;
    const beatSample = device?.variables.find(item => item.label === 'beat');
    const beat = beatSample?.value;
    const activeBeat = beat != null && Number(beat) === 1 && isRecent(beatSample.timestamp)
      && ['Conectado', 'Recibiendo datos'].includes(device?.status);
    const state = {
      bpm: value('bpm') ?? '--',
      beat: beat == null ? 'Latido sin datos' : (Number(beat) === 1 ? 'Último latido detectado' : 'Última muestra sin latido'),
      status: device?.status ?? 'Esperando datos',
      updated: device?.updatedAt != null ? dateFormat.format(device.updatedAt) : 'Sin datos',
      device: device?.name ?? 'Sin identificar',
      platform: device?.connected ? 'Ubidots' : (device ? 'Sin conectar' : 'Sin configurar'),
    };

    for (const field of fields) field.textContent = state[field.dataset.monitor];
    plot(device?.samples ?? []);
    beatIndicator.dataset.active = activeBeat;
    for (const area of statusAreas) area.dataset.receiving = state.status === 'Recibiendo datos';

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

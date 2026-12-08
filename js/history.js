import { cloudMessage } from './cloud.js';
import { checkboxes, choices, formattedTime, localTime } from './storage-view.js';

const countLabel = new Intl.NumberFormat('es');
const svgNamespace = 'http://www.w3.org/2000/svg';

export function initializeHistory(cloud, devices) {
  const get = id => document.getElementById(id);
  const dialog = get('history');
  const form = get('history-filters');
  const source = form.elements.device;
  const variables = get('history-variables');
  const message = get('history-message');
  const info = get('history-page-info');
  const count = get('history-count');
  const rows = get('history-rows');
  const results = get('history-results');
  const next = get('history-next');
  const previous = get('history-prev');
  const chart = get('history-chart');
  const plot = chart.querySelector('svg');
  const exportPanel = get('history-export');
  const exportMessage = get('export-message');
  const csv = get('export-csv');
  const xlsx = get('export-xlsx');
  const cancelExport = get('cancel-export');
  let session = null;
  let sessionStatus = cloud.configured ? 'checking' : 'signed-out';
  let controller = null;
  let exportController = null;
  let query = null;
  let cursors = [];
  let forward = null;

  function startRequest() {
    controller?.abort();
    controller = new AbortController();
    return controller.signal;
  }

  function resetResults() {
    controller?.abort();
    query = null;
    forward = null;
    cursors = [];
    count.disabled = true;
    chart.hidden = results.hidden = true;
    plot.replaceChildren();
    rows.replaceChildren();
    info.textContent = '';
  }

  function filters() {
    const selected = [...variables.querySelectorAll('input:checked')].map(input => input.value);
    return { device: source.value, variables: selected, from: localTime(form.elements.from.value),
      to: localTime(form.elements.to.value) };
  }

  function showEmptyMessage() {
    if (!cloud.configured) message.textContent = 'Supabase sin configurar.';
    else if (sessionStatus === 'checking') message.textContent = 'Comprobando la sesión…';
    else if (sessionStatus === 'unavailable') message.textContent = 'Comprueba la sesión desde Configuración → Almacenamiento.';
    else if (!session) message.textContent = 'Inicia sesión desde Configuración → Almacenamiento.';
    else message.textContent = session.devices.length ? '' : 'Todavía no hay dispositivos registrados en Supabase.';
  }

  async function loadVariables() {
    resetResults();
    checkboxes(variables, []);
    if (!source.value) return;
    const signal = startRequest();
    const id = source.value;

    try {
      const data = await cloud.call('variables', { device: id }, signal);
      if (signal.aborted) return;
      checkboxes(variables, data.variables.map(label => [label, label]));
      const current = session.devices.find(device => device.id === id)?.variables ?? [];
      for (const input of variables.querySelectorAll('input')) input.checked = current.includes(input.value);
    } catch (error) {
      if (!signal.aborted) message.textContent = cloudMessage(error);
    }
  }

  function setSession(data, status) {
    session = data;
    sessionStatus = status;
    resetResults();
    checkboxes(variables, []);
    showEmptyMessage();
    form.hidden = exportPanel.hidden = !data?.devices.length;
    if (!data) {
      exportController?.abort();
      form.reset();
      source.replaceChildren();
      exportMessage.textContent = '';
    }
    if (dialog.open && data?.devices.length) setSources();
  }

  function setSources() {
    const selected = devices.selected()?.id || source.value;
    choices(session.devices, source, 'Seleccionar dispositivo');
    source.value = session.devices.some(device => device.id === selected) ? selected : session.devices[0].id;
    void loadVariables();
  }

  function draw(records, selectedVariables) {
    plot.replaceChildren();
    chart.hidden = true;
    if (selectedVariables.length !== 1) return;
    const points = records.filter(row => row.value !== null && /^-?\d/.test(row.value) && Number.isFinite(Number(row.value)));
    if (points.length === 0) return;

    const first = BigInt(points[0].timestamp);
    const span = Number(BigInt(points.at(-1).timestamp) - first) || 1;
    const values = points.map(row => Number(row.value));
    const scale = Math.max(...values.map(Math.abs)) || 1;
    const normalized = values.map(value => value / scale);
    const min = Math.min(...normalized);
    const range = Math.max(...normalized) - min || 1;
    for (const [index, point] of points.entries()) {
      const marker = document.createElementNS(svgNamespace, 'circle');
      marker.setAttribute('cx', (12 + Number(BigInt(point.timestamp) - first) / span * 576).toFixed(2));
      marker.setAttribute('cy', (128 - (normalized[index] - min) / range * 108).toFixed(2));
      marker.setAttribute('r', '2.5');
      plot.append(marker);
    }
    get('history-chart-title').textContent = selectedVariables[0] + ' · vista de la página';
    chart.hidden = false;
  }

  function render(records) {
    rows.replaceChildren(...records.map(row => {
      const line = document.createElement('tr');
      for (const value of [formattedTime(row.timestamp), row.variable, row.value ?? 'Ausente',
        row.tier === 'archive' ? 'Histórico' : 'Reciente']) {
        const cell = document.createElement('td');
        cell.textContent = value;
        line.append(cell);
      }
      return line;
    }));
    message.textContent = records.length ? '' : 'Sin mediciones en el intervalo y las variables seleccionadas.';
    info.textContent = 'Página ' + countLabel.format(cursors.length) + ' · ' + countLabel.format(records.length) + ' registros';
    results.hidden = !records.length && cursors.length === 1 && forward === null;
    next.disabled = forward === null;
    previous.disabled = cursors.length < 2;
    count.disabled = false;
    draw(records, query.variables);
  }

  async function page(cursor) {
    const signal = startRequest();
    previous.disabled = next.disabled = count.disabled = true;
    message.textContent = 'Consultando historial…';
    try {
      let data;
      let after = cursor;
      do {
        data = await cloud.call('history', { ...query, after }, signal);
        if (signal.aborted) return;
        query.revision = data.revision;
        after = data.next;
      } while (!data.rows.length && after !== null);
      forward = after;
      render(data.rows);
    } catch (error) {
      if (signal.aborted) return;
      resetResults();
      message.textContent = cloudMessage(error);
    }
  }

  get('open-history').addEventListener('click', () => {
    dialog.showModal();
    if (session?.devices.length) setSources();
  });
  get('close-history').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    resetResults();
    exportController?.abort();
    showEmptyMessage();
  });
  source.addEventListener('change', () => {
    showEmptyMessage();
    void loadVariables();
  });
  form.addEventListener('change', event => {
    if (event.target === source) return;
    if (event.target.type === 'checkbox' && variables.querySelectorAll('input:checked').length > 3) {
      event.target.checked = false;
      message.textContent = 'Puedes consultar hasta tres variables por página.';
      return;
    }
    resetResults();
    showEmptyMessage();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    resetResults();
    try {
      query = filters();
      if (!query.device || !query.variables.length) {
        message.textContent = 'Selecciona un dispositivo y al menos una variable.';
        return;
      }
      cursors = [null];
      void page(null);
    } catch (error) {
      message.textContent = cloudMessage(error);
    }
  });
  next.addEventListener('click', () => {
    if (forward === null) return;
    cursors.push(forward);
    void page(forward);
  });
  previous.addEventListener('click', () => {
    if (cursors.length < 2) return;
    cursors.pop();
    void page(cursors.at(-1));
  });
  count.addEventListener('click', async () => {
    const signal = startRequest();
    count.disabled = true;
    try {
      const { total } = await cloud.call('count', query, signal);
      if (!signal.aborted) message.textContent = countLabel.format(total) + ' registros en el intervalo.';
    } catch (error) {
      if (!signal.aborted) message.textContent = cloudMessage(error);
    } finally {
      if (!signal.aborted) count.disabled = false;
    }
  });

  async function exportRecords(format) {
    if (exportController) return;
    exportController = new AbortController();
    const { signal } = exportController;
    csv.disabled = xlsx.disabled = true;
    cancelExport.hidden = false;
    exportMessage.textContent = 'Preparando exportación…';
    try {
      const filter = filters();
      const allDevices = get('export-scope').value === 'all';
      const allVariables = get('export-variables').value === 'all';
      const sources = session.devices.filter(device => allDevices || device.id === filter.device);
      if (!sources.length || (!allVariables && !filter.variables.length)) {
        throw Object.assign(new Error(), { userMessage: 'Elige los dispositivos y las variables que se exportarán.' });
      }
      // Request a save location while the click still has user activation.
      const target = window.showSaveFilePicker ? await showSaveFilePicker({ suggestedName: 'monitor-cardiaco.' + format }) : null;
      const { exportHistory } = await import('./export.js');
      const total = await exportHistory({ cloud, sources, filter, allVariables, format, target, signal,
        progress: value => { exportMessage.textContent = countLabel.format(value) + ' registros procesados.'; } });
      exportMessage.textContent = 'Exportación completada · ' + countLabel.format(total) + ' registros.';
    } catch (error) {
      exportMessage.textContent = signal.aborted || error.name === 'AbortError' ? 'Exportación cancelada.' : cloudMessage(error);
    } finally {
      exportController = null;
      csv.disabled = xlsx.disabled = false;
      cancelExport.hidden = true;
    }
  }
  csv.addEventListener('click', () => void exportRecords('csv'));
  xlsx.addEventListener('click', () => void exportRecords('xlsx'));
  cancelExport.addEventListener('click', () => exportController?.abort());
  showEmptyMessage();
  return { setSession };
}

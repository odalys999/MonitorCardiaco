import { cloudMessage } from './cloud.js';

const number = new Intl.NumberFormat('es');
const sizeFormat = new Intl.NumberFormat('es', { maximumFractionDigits: 2 });
const unavailable = 'No disponible';
const amount = value => value == null ? unavailable : number.format(value);

function space(bytes) {
  if (bytes == null) return unavailable;
  const unit = bytes >= 1e9 ? 'GB' : (bytes >= 1e6 ? 'MB' : (bytes >= 1e3 ? 'KB' : 'B'));
  const scale = { GB: 1e9, MB: 1e6, KB: 1e3, B: 1 };
  return sizeFormat.format(bytes / scale[unit]) + ' ' + unit;
}
const percent = new Intl.NumberFormat('es', { style: 'percent', maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat('es', { dateStyle: 'medium', timeStyle: 'short' });

export function localTime(value) {
  if (!value) return null;
  const ms = new Date(value).getTime();
  if (!Number.isFinite(ms)) throw Object.assign(new Error(), { userMessage: 'Revisa el intervalo de fechas.' });
  return (BigInt(ms) * 1000n).toString();
}

export function formattedTime(value) {
  const us = BigInt(value);
  const remainder = ((us % 1000000n) + 1000000n) % 1000000n;
  const milliseconds = (us - remainder) / 1000n;
  const instant = new Date(Number(milliseconds));
  if (!Number.isFinite(instant.getTime())) return value + ' µs Unix';
  return instant.toISOString().replace(/\.000Z$/, '.' + remainder.toString().padStart(6, '0') + 'Z');
}

export function choices(items, named, allOption) {
  named.replaceChildren(new Option(allOption, ''), ...items.map(({ id, name }) => new Option(name, id)));
}

export function checkboxes(fieldset, entries) {
  for (const node of fieldset.querySelectorAll('label')) node.remove();
  for (const [value, text] of entries) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = value;
    label.append(input, document.createTextNode(text));
    fieldset.append(label);
  }
}

export function renderStorage(cloud, refreshSession, resetTheme) {
  const element = id => document.getElementById(id);
  const details = element('storage-settings');
  const advanced = element('storage-advanced');
  const management = element('manage-data');
  const account = element('cloud-account');
  const overview = element('storage-overview');
  const storageMessage = element('storage-message');
  const login = element('cloud-login');
  const logout = element('cloud-logout');
  const actions = element('cloud-actions');
  const retry = element('cloud-retry');
  const refresh = element('storage-refresh');
  const content = element('cloud-content');
  const status = element('cloud-status');
  const message = element('cloud-message');
  const metrics = element('storage-metrics');
  const archive = element('archive-form');
  const form = element('deletion-form');
  const confirm = element('confirm-deletion');
  const resume = element('resume-deletion');
  const multiple = element('delete-multiple-field');
  const deletionMessage = element('deletion-message');
  let session = null;
  let preview = null;
  let processing = false;

  let metricRequest;
  let statistics;

  function rows(target, values) {
    target.replaceChildren(...values.map(({ label, value, icon, note, meter }) => {
      const row = document.createElement('div');
      const term = document.createElement('dt');
      const description = document.createElement('dd');
      term.textContent = label;
      description.textContent = value;
      if (icon) {
        const namespace = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(namespace, 'svg');
        const use = document.createElementNS(namespace, 'use');
        svg.setAttribute('class', 'icon');
        svg.setAttribute('aria-hidden', 'true');
        use.setAttribute('href', './assets/icons/interface.svg#' + icon);
        svg.append(use);
        row.append(svg);
      }
      if (note) {
        const detail = document.createElement('small');
        detail.textContent = note;
        description.append(detail);
      }
      if (meter && meter[0] != null) {
        const [used, maximum] = meter;
        const indicator = document.createElement('meter');
        indicator.max = maximum;
        indicator.value = Math.min(used, maximum);
        indicator.setAttribute('aria-label', label + ' frente al máximo de referencia del plan gratuito');
        indicator.title = space(used) + ' sobre ' + space(maximum) + ' de referencia';
        description.append(indicator);
      }
      row.append(term, description);
      return row;
    }));
  }

  function showOverview(data, connected = true) {
    rows(overview, [
      { label: 'Conexión con la nube', value: connected ? 'Conectada' : unavailable, icon: 'cloud' },
      { label: 'Espacio de tus mediciones', value: space(data ? data.recentBytes + data.compressedBytes : null), icon: 'storage',
        note: data?.recentBytes > 0 ? 'Estimado' : '' },
      { label: 'Dispositivos registrados', value: amount(data?.devices), icon: 'device' },
      { label: 'Mediciones guardadas', value: amount(data ? data.recent + data.archived : null), icon: 'signal' },
      { label: 'Última sincronización', value: data?.lastSync ? date.format(new Date(data.lastSync))
        : (data ? 'Sin sincronizaciones' : unavailable), icon: 'clock' },
    ]);
  }

  function showAdvanced(data) {
    const list = [
      ['PostgreSQL · uso del proyecto', space(data.databaseUsage)],
      ['PostgreSQL · capacidad disponible', space(data.databaseAvailable)],
      ['PostgreSQL · tamaño estimado de filas recientes', space(data.recentBytes), [data.recentBytes, 500_000_000]],
      ['Supabase Storage · uso del proyecto', space(data.storageUsage)],
      ['Supabase Storage · capacidad disponible', space(data.storageAvailable)],
      ['Supabase Storage · bloques activos de esta cuenta', space(data.compressedBytes), [data.compressedBytes, 1_000_000_000]],
      ['Bloques históricos', amount(data.blocks)],
      ['Tamaño original de los registros archivados', space(data.originalBytes)],
      ['Tamaño comprimido', space(data.compressedBytes)],
      ['Ahorro', data.originalBytes ? percent.format(1 - data.compressedBytes / data.originalBytes) : unavailable],
    ];
    rows(metrics, list.map(([label, value, meter]) => ({ label, value, meter })));
  }

  function resetMetrics() {
    metricRequest?.abort();
    statistics = null;
    overview.replaceChildren();
    metrics.replaceChildren();
  }

  async function loadStats() {
    if (!session || !details.open) return;
    metricRequest?.abort();
    metricRequest = new AbortController();
    const { signal } = metricRequest;
    storageMessage.textContent = 'Consultando el almacenamiento…';
    try {
      const result = await cloud.call('statistics', {}, signal);
      if (signal.aborted) return;
      statistics = result;
      storageMessage.textContent = '';
      showOverview(statistics);
      if (advanced.open) showAdvanced(statistics);
    } catch (error) {
      if (signal.aborted) return;
      storageMessage.textContent = cloudMessage(error);
      showOverview(statistics, false);
    }
  }

  function renderMode() {
    const mode = form.elements.mode.value;
    const selectField = element('delete-device-field');
    selectField.hidden = !['device', 'range'].includes(mode);
    form.elements.device.required = mode === 'device';
    selectField.firstChild.textContent = mode === 'range' ? 'Dispositivo (opcional)' : 'Dispositivo';
    multiple.hidden = mode !== 'devices';
    element('deletion-dates').hidden = mode !== 'range';
    form.elements.from.required = form.elements.to.required = mode === 'range';
    confirm.hidden = true;
    confirm.reset();
    preview = null;
  }

  function setSession(data, sessionStatus = 'checking') {
    if (!data || data.revision !== session?.revision) resetMetrics();
    session = data;
    account.textContent = data ? cloud.accountEmail || 'Cuenta autenticada' : '';
    account.hidden = !data;
    status.textContent = !cloud.configured ? 'Supabase sin configurar.' : {
      checking: 'Comprobando la sesión…',
      unavailable: 'No se pudo comprobar la sesión.',
      'signed-in': 'Conectado a Supabase · sesión autorizada.',
      'signed-out': 'Supabase configurado · inicia sesión.',
    }[sessionStatus];
    login.hidden = !cloud.configured || sessionStatus !== 'signed-out';
    retry.hidden = sessionStatus !== 'unavailable';
    actions.hidden = !data && retry.hidden;
    content.hidden = !data;
    management.hidden = !data?.admin;
    if (!data?.admin) management.open = false;
    storageMessage.textContent = !cloud.configured ? 'Nube sin configurar.' : {
      checking: 'Comprobando la conexión…',
      unavailable: 'Comprueba tu sesión en Cuenta.',
      'signed-in': '',
      'signed-out': 'Inicia sesión en Cuenta para consultar el almacenamiento.',
    }[sessionStatus];
    element('archive-settings').hidden = !data?.admin;
    resume.hidden = !data?.job;
    form.hidden = Boolean(data?.job);
    if (!data) {
      message.textContent = '';
      login.reset();
      archive.reset();
      form.reset();
      element('deletion-preview').textContent = '';
      advanced.open = false;
      multiple.querySelectorAll('label').forEach(node => node.remove());
      form.elements.device.replaceChildren();
      deletionMessage.textContent = '';
      element('archive-message').textContent = '';
    } else {
      const selected = form.elements.device.value;
      choices(data.devices, form.elements.device, 'Todos los dispositivos autorizados');
      if (data.devices.some(device => device.id === selected)) form.elements.device.value = selected;
      checkboxes(multiple, data.devices.map(({ id, name }) => [id, name]));
      if (details.open) void loadStats();
    }
    renderMode();
  }

  async function action(button, output, perform) {
    button.disabled = true;
    output.textContent = '';
    try { await perform(); }
    catch (error) { output.textContent = cloudMessage(error); }
    finally { button.disabled = false; }
  }

  details.closest('dialog').addEventListener('close', () => {
    login.reset();
    confirm.reset();
  });
  details.addEventListener('toggle', () => { if (details.open) void loadStats(); });
  advanced.addEventListener('toggle', () => { if (advanced.open && statistics) showAdvanced(statistics); });

  login.addEventListener('submit', event => {
    event.preventDefault();
    const { email, password } = login.elements;
    const credentials = [email.value.trim(), password.value];
    password.value = '';
    void action(event.submitter, message, async () => {
      try { await cloud.signIn(...credentials); }
      finally { credentials.fill(''); }
    });
  });

  logout.addEventListener('click', () => { void action(logout, message, () => cloud.signOut()); });
  retry.addEventListener('click', () => { void action(retry, message, () => cloud.retry()); });
  refresh.addEventListener('click', () => void loadStats());

  archive.addEventListener('submit', event => {
    event.preventDefault();
    const archiveMessage = element('archive-message');
    void action(event.submitter, archiveMessage, async () => {
      const { archived } = await cloud.call('archive', { to: localTime(archive.elements.before.value) });
      archiveMessage.textContent = archived ? number.format(archived) + ' mediciones archivadas y verificadas.' : 'Sin mediciones que archivar.';
      await loadStats();
    });
  });

  form.addEventListener('change', renderMode);
  form.addEventListener('submit', event => {
    event.preventDefault();
    renderMode();
    void action(event.submitter, deletionMessage, async () => {
      const mode = form.elements.mode.value;
      const device = form.elements.device.value;
      const ids = mode === 'devices'
        ? [...multiple.querySelectorAll('input:checked')].map(input => input.value)
        : (['device', 'range'].includes(mode) && device ? [device] : []);
      if (mode === 'devices' && !ids.length) throw Object.assign(new Error(), { userMessage: 'Selecciona al menos un dispositivo.' });
      preview = await cloud.call('preview-delete', {
        mode, ids, from: mode === 'range' ? localTime(form.elements.from.value) : null,
        to: mode === 'range' ? localTime(form.elements.to.value) : null,
      });
      const impact = mode === 'devices' || mode === 'reset' ? 'Dispositivos y credenciales que se eliminarán' : 'Dispositivos cuyo historial se revisará';
      element('deletion-preview').textContent = impact + ': ' + number.format(preview.devices)
        + ' · Mediciones recientes: ' + number.format(preview.recent)
        + ' · Bloques afectados: ' + number.format(preview.blocks)
        + ' · Mediciones archivadas: ' + (mode === 'range' ? 'hasta ' : '') + number.format(preview.archivedUpperBound)
        + (mode === 'reset' ? ' · Se restablecerá la apariencia.' : '');
      confirm.hidden = false;
      confirm.elements.password.focus();
    });
  });

  async function run(job) {
    if (processing) return;
    processing = true;
    resume.disabled = true;
    try {
      let result;
      do {
        result = await cloud.call('delete-step', { job });
        deletionMessage.textContent = 'Bloques procesados: ' + number.format(result.blocksProcessed ?? 0) + '.';
      } while (result.status === 'running');
      if (result.mode === 'reset') resetTheme();
      await refreshSession();
      deletionMessage.textContent = 'Eliminación completada.'
        + (result.cleanup?.more ? ' Revisa la limpieza pendiente de archivos.' : '');
    } catch (error) {
      await refreshSession().catch(() => {});
      throw error;
    } finally {
      resume.disabled = false;
      processing = false;
    }
  }

  confirm.addEventListener('submit', event => {
    event.preventDefault();
    if (!preview || processing) return;
    const { password, confirmation } = confirm.elements;
    const input = { job: preview.job, password: password.value, confirmation: confirmation.value };
    password.value = '';
    void action(event.submitter, deletionMessage, async () => {
      try { await cloud.call('start-delete', input); }
      catch (error) {
        if (!['password', 'rate'].includes(error.message)) await refreshSession().catch(() => {});
        throw error;
      } finally { input.password = ''; }
      confirm.hidden = true;
      confirm.reset();
      form.hidden = true;
      await run(input.job);
    });
  });

  resume.addEventListener('click', () => {
    if (session?.job) void action(resume, deletionMessage, () => run(session.job.id));
  });
  element('cleanup-storage').addEventListener('click', event => {
    void action(event.currentTarget, deletionMessage, async () => {
      const result = await cloud.call('cleanup');
      deletionMessage.textContent = number.format(result.removed) + ' archivos retirados.'
        + (result.more ? ' Puedes volver a comprobar la cola.' : '');
    });
  });

  setSession(null);
  return { setSession, showMessage: error => { message.textContent = cloudMessage(error); } };
}

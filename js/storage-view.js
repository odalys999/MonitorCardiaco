import { cloudMessage } from './cloud.js';

const number = new Intl.NumberFormat('es');
const byteFormat = new Intl.NumberFormat('es', { style: 'unit', unit: 'byte', maximumFractionDigits: 0 });
const kbFormat = new Intl.NumberFormat('es', { style: 'unit', unit: 'kilobyte', maximumFractionDigits: 2 });
const mbFormat = new Intl.NumberFormat('es', { style: 'unit', unit: 'megabyte', maximumFractionDigits: 3 });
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
  const danger = element('danger-zone');
  const form = element('deletion-form');
  const confirm = element('confirm-deletion');
  const resume = element('resume-deletion');
  const multiple = element('delete-multiple-field');
  const deletionMessage = element('deletion-message');
  let session = null;
  let preview = null;
  let processing = false;

  function show(metricsData) {
    const amount = value => value == null ? 'No disponible' : number.format(value);
    function space(value) {
      if (value == null) return 'No disponible';
      if (value < 1_000) return byteFormat.format(value);
      if (value < 1_000_000) return kbFormat.format(value / 1_000);
      return mbFormat.format(value / 1_000_000);
    }
    const list = [
      ['PostgreSQL · uso del proyecto', space(metricsData.databaseUsage)],
      ['PostgreSQL · capacidad disponible', space(metricsData.databaseAvailable)],
      ['PostgreSQL · filas recientes de esta cuenta', space(metricsData.recentBytes), metricsData.recentBytes, 500_000_000],
      ['Storage · uso del proyecto', space(metricsData.storageUsage)],
      ['Storage · capacidad disponible', space(metricsData.storageAvailable)],
      ['Storage · bloques activos de esta cuenta', space(metricsData.compressedBytes), metricsData.compressedBytes, 1_000_000_000],
      ['Dispositivos registrados', amount(metricsData.devices)],
      ['Mediciones almacenadas', amount(metricsData.recent + metricsData.archived)],
      ['Bloques históricos', amount(metricsData.blocks)],
      ['Tamaño original de los bloques', space(metricsData.originalBytes)],
      ['Tamaño comprimido', space(metricsData.compressedBytes)],
      ['Ahorro real', metricsData.originalBytes ? percent.format(1 - metricsData.compressedBytes / metricsData.originalBytes) : 'No disponible'],
      ['Última sincronización', metricsData.lastSync ? date.format(new Date(metricsData.lastSync)) : 'No disponible'],
    ];
    metrics.replaceChildren(...list.map(([label, value, used, planMaximum]) => {
      const row = document.createElement('div');
      const term = document.createElement('dt');
      const desc = document.createElement('dd');
      term.textContent = label;
      desc.textContent = value;
      if (planMaximum && used != null) {
        const meter = document.createElement('meter');
        meter.max = planMaximum;
        meter.value = Math.min(used, planMaximum);
        meter.setAttribute('aria-label', label + ' frente al máximo de referencia del plan gratuito');
        meter.title = value + ' sobre ' + space(planMaximum) + ' de referencia';
        desc.append(meter);
      }
      row.append(term, desc);
      return row;
    }));
  }

  async function loadStats() {
    if (!session) return;
    try { show(await cloud.call('statistics')); }
    catch (error) { message.textContent = cloudMessage(error); }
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
    session = data;
    status.textContent = !cloud.configured ? 'Supabase sin configurar.' : {
      checking: 'Comprobando la sesión…',
      unavailable: 'No se pudo comprobar la sesión.',
      'signed-in': 'Conectado a Supabase · sesión autorizada.',
      'signed-out': 'Supabase configurado · inicia sesión.',
    }[sessionStatus];
    login.hidden = !cloud.configured || sessionStatus !== 'signed-out';
    retry.hidden = sessionStatus !== 'unavailable';
    refresh.hidden = !data;
    actions.hidden = !data && retry.hidden;
    content.hidden = !data;
    danger.hidden = !data?.admin;
    element('archive-settings').hidden = !data?.admin;
    resume.hidden = !data?.job;
    form.hidden = Boolean(data?.job);
    if (!data) {
      message.textContent = '';
      login.reset();
      archive.reset();
      form.reset();
      element('deletion-preview').textContent = '';
      metrics.replaceChildren();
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

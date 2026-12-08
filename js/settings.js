export function initializeSettings(devices, saveDevice, validateDevice) {
  const dialog = document.querySelector('#settings');
  const openButton = document.querySelector('#open-settings');
  const closeButton = document.querySelector('#close-settings');
  const selection = document.querySelector('#device-selection');
  const deviceStatus = document.querySelector('#selected-device-status');
  const addButton = document.querySelector('#add-device');
  const editButton = document.querySelector('#edit-device');
  const validateButton = document.querySelector('#validate-device');
  const cancelButton = document.querySelector('#cancel-device');
  const editor = document.querySelector('#device-editor');
  const form = document.querySelector('#device-form');
  const heading = document.querySelector('#device-form-title');
  const tokenHint = document.querySelector('#token-hint');
  const error = document.querySelector('#device-form-error');
  const feedback = document.querySelector('#device-connection-status');
  const { deviceName, token } = form.elements;
  const tokenField = document.querySelector('#ubidots-token-field');
  let editingId = null;
  let online = false;
  let operation;
  const saveButton = document.querySelector('#save-device');

  function renderDevices() {
    const selected = devices.selected();
    const options = devices.list().map(({ name, id }) => new Option(name, id));
    selection.replaceChildren(new Option('Sin dispositivo', ''), ...options);
    selection.value = selected?.id ?? '';
    selection.disabled = options.length === 0;
    editButton.disabled = !selected;
    validateButton.hidden = !online || !selected?.connected || !editor.hidden;
    deviceStatus.textContent = selected ? [selected.connected && selected.label, selected.status, selected.detail].filter(Boolean).join(' · ')
      : (options.length ? 'Selecciona un dispositivo para ver su estado.' : 'Sin dispositivos registrados.');
  }

  function hideForm() {
    operation?.abort();
    operation = null;
    saveButton.disabled = validateButton.disabled = false;
    form.reset();
    editor.hidden = true;
    error.textContent = feedback.textContent = '';
    editingId = null;
    renderDevices();
  }

  function showForm(device) {
    hideForm();
    editingId = device?.id ?? null;
    heading.textContent = editingId ? 'Editar dispositivo' : 'Añadir dispositivo';
    deviceName.value = device?.name ?? '';
    tokenField.hidden = !online;
    token.required = online && !editingId;
    tokenHint.hidden = !online || !editingId;
    tokenHint.textContent = 'Deja el token vacío para cambiar solo el nombre.';
    saveButton.textContent = !online || editingId ? 'Guardar dispositivo' : 'Conectar dispositivo';
    editor.hidden = false;
    renderDevices();
    deviceName.focus();
  }

  function progress(message, signal) {
    if (!signal.aborted) feedback.textContent = message;
  }

  openButton.addEventListener('click', () => dialog.showModal());
  closeButton.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', hideForm);

  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;

    const bounds = dialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right
      || event.clientY < bounds.top || event.clientY > bounds.bottom) {
      dialog.close();
    }
  });

  selection.addEventListener('change', () => {
    const id = selection.value;
    hideForm();
    devices.select(id);
  });
  addButton.addEventListener('click', () => showForm(null));
  editButton.addEventListener('click', () => showForm(devices.selected()));
  cancelButton.addEventListener('click', () => {
    const target = editingId ? editButton : addButton;
    hideForm();
    target.focus();
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (operation) return;
    operation = new AbortController();
    const { signal } = operation;
    saveButton.disabled = true;
    error.textContent = '';
    const credential = token.value.trim();
    const name = deviceName.value.trim();
    token.value = '';
    const result = await saveDevice({
      id: editingId,
      name,
      token: credential,
    }, signal, message => progress(message, signal));
    if (signal.aborted) return;
    operation = null;
    saveButton.disabled = false;
    feedback.textContent = '';

    if (result.message) {
      error.textContent = result.message;
      return;
    }

    hideForm();
    if (result.label) {
      feedback.textContent = `${name} · ${result.label}. Dispositivo conectado correctamente.`;
    }
    selection.focus();
  });
  validateButton.addEventListener('click', async () => {
    const selected = devices.selected();
    if (!selected?.connected || operation) return;
    operation = new AbortController();
    const { signal } = operation;
    validateButton.disabled = true;
    const result = await validateDevice(selected.id, signal, message => progress(message, signal));
    if (signal.aborted) return;
    operation = null;
    validateButton.disabled = false;
    feedback.textContent = result.message || `${selected.name} · ${result.label}. Conexión verificada.`;
  });

  devices.subscribe(renderDevices);
  renderDevices();
  return { resetDeviceForm: hideForm, setOnline(value) { online = value; renderDevices(); } };
}

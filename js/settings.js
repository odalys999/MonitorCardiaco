export function initializeSettings(devices, saveDevice) {
  const dialog = document.querySelector('#settings');
  const openButton = document.querySelector('#open-settings');
  const closeButton = document.querySelector('#close-settings');
  const selection = document.querySelector('#device-selection');
  const deviceStatus = document.querySelector('#selected-device-status');
  const addButton = document.querySelector('#add-device');
  const editButton = document.querySelector('#edit-device');
  const cancelButton = document.querySelector('#cancel-device');
  const form = document.querySelector('#device-form');
  const heading = document.querySelector('#device-form-title');
  const tokenHint = document.querySelector('#token-hint');
  const error = document.querySelector('#device-form-error');
  const { deviceName, deviceLabel, token, variable1, variable2, variable3 } = form.elements;
  const variableFields = [variable1, variable2, variable3];
  let editingId = null;
  let formVersion = 0;
  const saveButton = form.querySelector('[type=submit]');

  function renderDevices() {
    const selected = devices.selected();
    const options = devices.list().map(({ name, id }) => new Option(name, id));
    selection.replaceChildren(new Option('Sin dispositivo', ''), ...options);
    selection.value = selected?.id ?? '';
    selection.disabled = options.length === 0;
    editButton.disabled = !selected;
    deviceStatus.textContent = selected?.status
      ?? (options.length ? 'Selecciona un dispositivo para ver su estado.' : 'Sin dispositivos registrados.');
  }

  function hideForm() {
    formVersion++;
    form.reset();
    form.hidden = true;
    error.textContent = '';
    editingId = null;
  }

  function showForm(device) {
    hideForm();
    editingId = device?.id ?? null;
    heading.textContent = editingId ? 'Editar dispositivo' : 'Añadir dispositivo';
    deviceName.value = device?.name ?? '';
    deviceLabel.value = device?.label ?? '';
    token.required = !editingId;
    tokenHint.textContent = editingId ? 'Deja este campo vacío para conservar el token actual.' : '';
    variableFields.forEach((field, index) => {
      field.value = device?.variables[index].label ?? '';
    });
    form.hidden = false;
    deviceName.focus();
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
    hideForm();
    devices.select(selection.value);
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
    const submittedVersion = formVersion;
    saveButton.disabled = true;
    const message = await saveDevice({
      id: editingId,
      name: deviceName.value.trim(),
      label: deviceLabel.value.trim(),
      token: token.value.trim(),
      variables: variableFields.map(field => field.value.trim()),
    });
    saveButton.disabled = false;
    if (submittedVersion !== formVersion) return;

    if (message) {
      error.textContent = message;
      return;
    }

    hideForm();
    selection.focus();
  });

  devices.subscribe(renderDevices);
  renderDevices();
  return { resetDeviceForm: hideForm };
}

const waiting = 'Esperando datos';

export function createDeviceStore() {
  const devices = new Map();
  const events = new EventTarget();
  let selectedId = null;
  let nextId = 0;

  function notify() {
    events.dispatchEvent(new Event('change'));
  }

  return {
    subscribe(listener) {
      events.addEventListener('change', listener);
    },

    list() {
      return Array.from(devices.values(), ({ id, name }) => ({ id, name }));
    },

    selected() {
      const device = devices.get(selectedId);
      if (!device) return null;
      const { id, name, label, variables, status, updatedAt } = device;
      return {
        id, name, label, status, updatedAt,
        variables: variables.map(variable => ({ ...variable })),
      };
    },

    select(id) {
      selectedId = devices.has(id) ? id : null;
      notify();
    },

    save({ id, name, label, token, variables }) {
      const existing = devices.get(id);
      if (id && !existing) return 'Selecciona un dispositivo registrado.';
      if (!name || !label || (!token && !existing) || variables.length !== 3 || variables.some(value => !value)) {
        return 'Completa el nombre, el token, el dispositivo y las tres variables.';
      }
      if (new Set(variables).size !== variables.length) {
        return 'Usa un identificador distinto para cada variable.';
      }

      const key = token || existing.token;
      if (Array.from(devices.values()).some(device => device.id !== id && device.token === key)) {
        return 'Este token ya está asociado a otro dispositivo.';
      }

      const sameSource = existing && existing.label === label && existing.token === key;
      const previousVariables = sameSource ? existing.variables : [];
      const slots = variables.map(variableLabel =>
        previousVariables.find(variable => variable.label === variableLabel)
          ?? { label: variableLabel, value: null, timestamp: null });
      const newest = Math.max(...slots.map(variable => variable.timestamp ?? -Infinity));
      const deviceId = id ?? String(++nextId);

      devices.set(deviceId, {
        id: deviceId,
        name,
        label,
        token: key,
        variables: slots,
        status: newest === -Infinity ? waiting : existing.status,
        updatedAt: newest === -Infinity ? null : newest,
      });

      selectedId = deviceId;
      notify();
      return '';
    },

    loadCloud(rows) {
      const previous = new Map(devices);
      devices.clear();
      for (const row of rows) {
        const old = previous.get(row.id);
        const prior = old?.label === row.source_label ? old.variables : [];
        const variables = row.variables.map(label =>
          prior.find(variable => variable.label === label) ?? { label, value: null, timestamp: null });
        const newest = Math.max(...variables.map(variable => variable.timestamp ?? -Infinity));
        devices.set(row.id, {
          id: row.id, name: row.name, label: row.source_label, variables,
          status: newest === -Infinity ? waiting : old.status,
          updatedAt: newest === -Infinity ? null : newest,
        });
      }
      if (!devices.has(selectedId)) selectedId = null;
      notify();
    },

    // The future data source must provide the saved device ID and variable label.
    recordMeasurement(id, sourceLabel, variableLabel, value, timestamp) {
      const device = devices.get(id);
      if (!device || device.label !== sourceLabel) return false;
      const variable = device.variables.find(entry => entry.label === variableLabel);
      const validValue = typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);
      if (!variable || !validValue || !Number.isFinite(timestamp)
        || Math.abs(timestamp) > 8.64e15 || (variable.timestamp !== null && timestamp < variable.timestamp)) {
        return false;
      }

      variable.value = value;
      variable.timestamp = timestamp;
      device.updatedAt = Math.max(...device.variables.map(entry => entry.timestamp ?? -Infinity));
      device.status = 'Recibiendo datos';
      notify();
      return true;
    },
  };
}

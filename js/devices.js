const waiting = 'Esperando datos';
const standardVariables = ['bpm', 'beat', 'ppg'];
const blank = label => ({ label, value: null, timestamp: null });

export function createDeviceStore() {
  const devices = new Map();
  const events = new EventTarget();
  let selectedId = null;
  let nextId = 0;

  function notify() {
    events.dispatchEvent(new Event('change'));
  }

  return {
    subscribe(listener) { events.addEventListener('change', listener); },
    list() { return Array.from(devices.values(), ({ id, name, connected }) => ({ id, name, connected })); },

    selected() {
      const device = devices.get(selectedId);
      if (!device) return null;
      return { ...device, variables: device.variables.map(variable => ({ ...variable })), samples: [...device.samples] };
    },

    select(id) {
      selectedId = devices.has(id) ? id : null;
      notify();
    },

    save({ id, name }) {
      if (!name || (id && !devices.has(id))) return 'Comprueba el nombre y el dispositivo.';
      const deviceId = id ?? String(++nextId);
      devices.set(deviceId, {
        id: deviceId, name, label: '', connected: false, variables: standardVariables.map(blank),
        status: waiting, updatedAt: null, samples: [],
      });
      selectedId = deviceId;
      notify();
      return '';
    },

    loadCloud(rows, linked = [], clear = false) {
      const previous = new Map(devices);
      const connectedIds = new Set(linked);
      devices.clear();
      for (const row of rows) {
        const old = previous.get(row.id);
        const connected = connectedIds.has(row.id);
        const keep = !clear && old?.label === row.source_label && old.connected === connected;
        const variables = row.variables.map(label => (keep && old.variables.find(item => item.label === label)) || blank(label));
        devices.set(row.id, {
          id: row.id, name: row.name, label: row.source_label, connected, variables,
          status: keep ? old.status : waiting, updatedAt: keep ? old.updatedAt : null,
          samples: keep ? old.samples : [], detail: keep ? old.detail : '',
        });
      }
      if (!devices.has(selectedId)) selectedId = null;
      notify();
    },

    updateLive(id, status, rows = [], detail = '') {
      const device = devices.get(id);
      if (!device?.connected) return;
      const previous = device.updatedAt;
      const ppg = new Map(device.samples.map(sample => [sample.timestamp, sample]));
      for (const row of rows) {
        const slot = device.variables.find(item => item.label === row.variable);
        const time = Number(BigInt(row.timestamp) / 1000n);
        if (!slot || !Number.isFinite(Number(row.value))) continue;
        if (slot.timestamp === null || time >= slot.timestamp) {
          slot.value = row.value;
          slot.timestamp = time;
        }
        if (slot.label === 'ppg') ppg.set(time, { timestamp: time, value: Number(row.value) });
      }
      device.samples = [...ppg.values()].sort((left, right) => left.timestamp - right.timestamp).slice(-120);
      const newest = Math.max(...device.variables.map(item => item.timestamp ?? -Infinity));
      device.updatedAt = newest === -Infinity ? null : newest;
      device.status = typeof status === 'function' ? status(device.updatedAt, previous) : status;
      device.detail = detail;
      notify();
    },
  };
}

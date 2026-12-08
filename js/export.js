import { formattedTime } from './storage-view.js';

const columns = ['Dispositivo ID', 'Dispositivo', 'Variable', 'Fecha UTC', 'Tiempo Unix (µs)', 'Valor JSON', 'Origen'];
const textEncoder = new TextEncoder();
const fallbackLimit = 64 * 1024 * 1024;
const mime = { csv: 'text/csv;charset=utf-8', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };

function csvLine(values) {
  return values.map(value => '"' + value.replaceAll('"', '""') + '"').join(',') + '\r\n';
}

function rowValues(device, row, format) {
  const text = value => format === 'csv' ? JSON.stringify(value) : value;
  return [device.id, text(device.name), text(row.variable), formattedTime(row.timestamp), row.timestamp, row.value ?? '',
    row.tier === 'archive' ? 'Histórico' : 'Reciente'];
}

async function downloadTarget(target, format) {
  if (target) {
    const stream = await target.createWritable();
    return { write: bytes => stream.write(bytes), finish: () => stream.close(), abort: () => stream.abort() };
  }
  const parts = [];
  let size = 0;
  return {
    write(bytes) {
      size += bytes.byteLength;
      if (size > fallbackLimit) throw Object.assign(new Error(), {
        userMessage: 'El navegador alcanzó el límite de descarga en memoria. Exporta un intervalo más corto.',
      });
      parts.push(bytes);
    },
    finish() {
      const url = URL.createObjectURL(new Blob(parts, { type: mime[format] }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'monitor-cardiaco.' + format;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    },
    abort() { parts.length = 0; },
  };
}

function excelWriter(output, signal) {
  const worker = new Worker(new URL('./xlsx-worker.js', import.meta.url));
  let pending = null;
  function abort() {
    worker.terminate();
    pending?.reject(new DOMException('Cancelada', 'AbortError'));
  }
  signal.addEventListener('abort', abort, { once: true });

  worker.onmessage = async ({ data }) => {
    try {
      if (data.error) throw new Error('unavailable');
      for (const buffer of data.parts) await output.write(new Uint8Array(buffer));
      pending?.resolve();
    } catch (error) {
      pending?.reject(error);
    }
  };
  worker.onerror = () => pending?.reject(new Error('unavailable'));

  return {
    send(action, rows = []) {
      signal.throwIfAborted();
      return new Promise((resolve, reject) => {
        pending = { resolve, reject };
        worker.postMessage({ action, rows });
      });
    },
    close() {
      signal.removeEventListener('abort', abort);
      worker.terminate();
    },
  };
}

export async function exportHistory({ cloud, sources, filter, allVariables, format, target, signal, progress }) {
  const output = await downloadTarget(target, format);
  let writer = null;
  let total = 0;
  let revision = null;
  try {
    if (format === 'xlsx') {
      writer = excelWriter(output, signal);
      await writer.send('open', [columns]);
    } else {
      await output.write(textEncoder.encode('\ufeff' + csvLine(columns)));
    }

    for (const device of sources) {
      const labels = await cloud.call('variables', { device: device.id }, signal);
      revision ??= labels.revision;
      if (labels.revision !== revision) throw new Error('stale');
      const selected = allVariables ? labels.variables : labels.variables.filter(label => filter.variables.includes(label));

      for (let offset = 0; offset < selected.length; offset += 3) {
        const variables = selected.slice(offset, offset + 3);
        let after = null;
        do {
          signal.throwIfAborted();
          const data = await cloud.call('history', { ...filter, device: device.id, variables, after, revision }, signal);
          const rows = data.rows.map(row => rowValues(device, row, format));
          if (writer) await writer.send('rows', rows);
          else await output.write(textEncoder.encode(rows.map(csvLine).join('')));
          total += rows.length;
          progress(total);
          after = data.next;
        } while (after !== null);
      }
    }
    if (writer) await writer.send('finish');
    signal.throwIfAborted();
    await output.finish();
    return total;
  } catch (error) {
    try { await output.abort(); } catch { /* The destination may already be closed. */ }
    throw error;
  } finally {
    writer?.close();
  }
}

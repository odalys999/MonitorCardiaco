// The owner can extend this allowlist without changing the registration form.
const knownDevices = Object.freeze(['medidor1', 'medidor2', 'medidor3']);
export const ubidotsVariables = Object.freeze(['bpm', 'beat', 'ppg']);

export class UbidotsError extends Error {
  constructor(code, retryAfter) {
    super(code);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

export function valuesPath(source, variable) {
  return '/api/v1.6/devices/' + encodeURIComponent(source) + '/' + variable + '/values/';
}

export function devicePath(source) {
  return '/api/v2.0/devices/~' + encodeURIComponent(source) + '/';
}

export async function detectUbidotsDevice(read, verifyPage) {
  const matches = [];
  let invalid = false;
  let denied = false;
  let unconfirmed = false;

  for (const label of knownDevices) {
    const { status: metadataStatus, body: metadata } = await read(devicePath(label));
    if (metadataStatus === 200 && (typeof metadata?.id !== 'string' || !metadata.id.trim() || metadata.label !== label)) {
      throw new UbidotsError('ubidots_data');
    }

    let hasData = false;
    let readable = false;
    let blocked = false;
    let missing = 0;
    for (const variable of ubidotsVariables) {
      const { status, body } = await read(valuesPath(label, variable), { page_size: 1 });
      if (status === 401) invalid = blocked = true;
      if (status === 403) denied = blocked = true;
      if (status === 404) missing++;
      if (status !== 200) continue;
      if (!Array.isArray(body?.results) || body.results.length > 1) throw new UbidotsError('ubidots_data');
      readable = true;
      if (body.results.length) {
        verifyPage(body.results, variable);
        hasData = true;
      }
    }

    const confirmedEmpty = metadata && metadata.variablesNumber === 0 && missing === ubidotsVariables.length;
    if (hasData || (metadata && readable) || confirmedEmpty) {
      matches.push({ label, externalId: metadata?.id ?? null, state: hasData ? 'connected' : 'waiting', blocked });
      if (matches.length > 1) throw new UbidotsError('ubidots_ambiguous');
    } else if ((metadata || readable) && !blocked) {
      unconfirmed = true;
    }
  }

  if (unconfirmed) throw new UbidotsError('ubidots_unconfirmed');
  if (matches.length === 1 && !matches[0].blocked) return matches[0];
  if (denied) throw new UbidotsError('ubidots_permission');
  if (invalid) throw new UbidotsError('ubidots_credentials');
  throw new UbidotsError('ubidots_device');
}

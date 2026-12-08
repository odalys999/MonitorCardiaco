import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium, devices as profiles } from 'playwright';
import { fixture, origin, owner, project, publicKey, stamp } from './fixture.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const captures = process.env.MONITOR_CAPTURES ? resolve(process.env.MONITOR_CAPTURES) : null;
const temporary = await mkdtemp(join(tmpdir(), 'monitor-browser-'));
if (captures) await mkdir(captures, { recursive: true });

const mime = { html: 'text/html', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml' };
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    const file = url.pathname === '/MonitorCardiaco/' ? 'index.html' : url.pathname.slice('/MonitorCardiaco/'.length);
    if (!/^(index\.html|(?:js|css|assets)\/[A-Za-z0-9_.\/-]+)$/.test(file) || file.includes('..')) {
      response.writeHead(404).end();
      return;
    }
    const data = await readFile(join(root, file));
    response.writeHead(200, { 'Content-Type': mime[file.split('.').at(-1)] || 'application/octet-stream' }).end(data);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port;
const liveTime = Date.now() - 1000;
const db = await fixture({
  ubidotsFetch(request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/v2.0/')) {
      if (url.pathname.endsWith('/~medidor3/') && request.headers.get('X-Auth-Token') === 'fixture-browser-empty') {
        return Response.json({ id: 'fixture-medidor3', label: 'medidor3', variablesNumber: 3 });
      }
      return new Response(null, { status: 403 });
    }
    const label = url.pathname.split('/').at(-4);
    if (label === 'medidor3' && request.headers.get('X-Auth-Token') === 'fixture-browser-empty') {
      if (url.searchParams.has('start')) return Response.json({ code: 403003 }, { status: 403 });
      return Response.json({ next: null, results: [] });
    }
    if (!['medidor1', 'medidor2'].includes(label)) return new Response(null, { status: 404 });
    const token = label === 'medidor2' ? 'fixture-browser-secondary' : 'fixture-browser-ubidots';
    if (request.headers.get('X-Auth-Token') !== token) return new Response(null, { status: 401 });
    const variable = url.pathname.split('/').at(-3);
    const readings = { bpm: [76], beat: [1], ppg: [327, 322] }[variable];
    const limit = Number(url.searchParams.get('page_size'));
    return Response.json({ next: null, results: readings.slice(0, limit).map((value, i) => ({ timestamp: liveTime - 200 * i, value })) });
  },
});
const deviceId = await db.create('Dispositivo de revisión');
const otherId = await db.create('Dispositivo secundario');
const exact = '1.0123456789012345678900';
assert.equal((await db.ingest(deviceId, 'dispositivo de revisión', [
  { variable: 'alpha', timestamp: stamp(1), value: exact },
  { variable: 'alpha', timestamp: stamp(1001), value: '2.001' },
  { variable: 'beta', timestamp: stamp(2001), value: null },
  { variable: 'gamma', timestamp: stamp(3001), value: '"marca de prueba"' },
])).status, 200);
assert.equal((await db.request('archive', { device: deviceId, to: stamp(1500) })).body.archived, 2);
assert.equal((await db.ingest(otherId, 'dispositivo secundario', [
  { variable: 'gamma', timestamp: stamp(3100), value: 'false' },
])).status, 200);

const executablePath = process.env.CHROMIUM_PATH || undefined;
const browser = await chromium.launch({ executablePath });

const authStorage = 'monitor-cardiaco.auth.' + new URL(project).hostname;
const authUser = {
  id: owner, aud: 'authenticated', role: 'authenticated', email: 'review@example.test',
  created_at: '2026-01-01T00:00:00Z', app_metadata: {}, user_metadata: {},
};
const encodeJWTPart = object => Buffer.from(JSON.stringify(object)).toString('base64url');

function authFixture(expiresIn = 3600) {
  return { expiresIn, accessTokens: new Set(), refreshTokens: new Map(),
    revoked: false, refreshes: 0, logins: 0, waitForSession: null, snapshotUnavailable: false, actions: [] };
}

async function connect(page, auth = authFixture()) {
  await page.route('**/js/supabase-config.js', route => route.fulfill({
    contentType: 'text/javascript',
    body: 'export const supabaseConfig = ' + JSON.stringify({ url: project, publishableKey: publicKey }),
  }));
  await page.route(project + '/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const cors = {
      'Access-Control-Allow-Origin': base,
      'Access-Control-Allow-Headers': 'content-type, apikey, authorization, x-client-info, x-supabase-api-version',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    };
    const reply = (status, json) => route.fulfill({ status, json, headers: cors });
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const headers = new Headers(await req.allHeaders());
    const jwt = headers.get('Authorization')?.replace(/^Bearer /, '');
    const valid = !auth.revoked && auth.accessTokens.has(jwt);
    if (url.pathname === '/auth/v1/token') {
      const grant = url.searchParams.get('grant_type');
      const data = req.postDataJSON();
      let sessionId;
      let expiresIn;
      if (grant === 'password') {
        auth.logins++;
        sessionId = randomUUID();
        expiresIn = auth.expiresIn;
      } else {
        sessionId = auth.refreshTokens.get(data.refresh_token);
        if (auth.revoked || !sessionId) return reply(400, { code: 'refresh_token_not_found', msg: 'Sesión expirada' });
        auth.refreshes++;
        auth.refreshTokens.delete(data.refresh_token);
        expiresIn = 3600;
      }
      const payload = { sub: owner, session_id: sessionId, email: authUser.email, exp: Math.floor(Date.now() / 1000) + expiresIn };
      const token = encodeJWTPart({ alg: 'HS256', typ: 'JWT' }) + '.' + encodeJWTPart(payload) + '.fixture-signature';
      const refreshToken = randomUUID();
      auth.accessTokens.add(token);
      auth.refreshTokens.set(refreshToken, sessionId);
      return reply(200, { access_token: token, refresh_token: refreshToken, token_type: 'bearer',
        expires_in: expiresIn, user: authUser });
    }
    if (url.pathname === '/auth/v1/logout') {
      return route.fulfill({ status: 204, headers: cors });
    }
    if (url.pathname === '/auth/v1/user') {
      return valid ? reply(200, authUser) : reply(401, { code: 'session_not_found', msg: 'Sesión inválida' });
    }
    const data = req.postDataJSON();
    if (data?.action) auth.actions.push(data.action);
    if (data?.action === 'session' && auth.waitForSession) await auth.waitForSession;
    if (data?.action === 'session' && auth.snapshotUnavailable) return reply(503, { error: 'unavailable' });
    if (valid) headers.set('Authorization', 'Bearer authorized-owner');
    headers.set('Origin', origin);
    const result = await db.handle(new Request(req.url(), { method: req.method(),
      headers, body: req.postData() }));
    return route.fulfill({ status: result.status, body: await result.text(), headers: { ...cors, 'Content-Type': 'application/json' } });
  });
}

const get = (page, id) => page.locator('#' + id);
const gear = page => page.getByRole('button', { name: 'Configuración', exact: true });
const storage = page => get(page, 'storage-settings').locator(':scope > summary');
const account = page => get(page, 'account-settings').locator(':scope > summary');
const advanced = page => get(page, 'storage-advanced').locator(':scope > summary');
const manage = page => get(page, 'manage-data').locator(':scope > summary');
const history = page => page.getByRole('button', { name: 'Historial', exact: true });
const noOverflow = page => page.evaluate(() => {
  const dialog = document.querySelector('dialog[open]');
  return document.documentElement.scrollWidth === innerWidth
    && (!dialog || dialog.scrollWidth <= dialog.clientWidth + 1);
});

async function save(page, name) {
  if (captures) await page.screenshot({ path: join(captures, name + '.png'), animations: 'disabled' });
}

async function auth(page) {
  await gear(page).click();
  await account(page).click();
  await page.getByLabel('Correo electrónico').fill('review@example.test');
  await page.getByLabel('Contraseña de la cuenta').fill('isolated-fixture');
  await page.getByRole('button', { name: 'Iniciar sesión' }).click();
  try {
    await get(page, 'cloud-account').waitFor({ state: 'visible', timeout: 5000 });
  } catch (error) {
    console.error('Estado del formulario de acceso:', await get(page, 'cloud-message').textContent());
    throw error;
  }
}

async function consult(page) {
  await history(page).click();
  await page.getByLabel('alpha', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Consultar', exact: true }).click();
  await get(page, 'history-rows').locator('tr').first().waitFor();
}

async function verifyDownloads(page) {
  await page.evaluate(() => { window.showSaveFilePicker = undefined; });
  await page.getByText('Exportar registros').click();
  for (const [name, ext] of [['CSV', 'csv'], ['Excel (.xlsx)', 'xlsx']]) {
    const waiting = page.waitForEvent('download');
    await page.getByRole('button', { name, exact: true }).click();
    const download = await waiting;
    const file = join(temporary, 'history.' + ext);
    await download.saveAs(file);
    if (ext === 'csv') {
      const raw = await readFile(file, 'utf8');
      assert(raw.includes(exact));
      assert(raw.includes('2023-11-14T22:13:20.000001Z'));
      assert(!raw.includes('fixture-token'));
      assert(raw.includes('Histórico') && raw.includes('Reciente'));
      const result = spawnSync('python3', ['-c', 'import csv,sys; rows=list(csv.reader(open(sys.argv[1],encoding="utf-8-sig"))); assert len(rows)==5; assert len(rows[0])==7', file]);
      assert.equal(result.status, 0, result.stderr.toString());
    } else {
      const result = spawnSync('python3', ['-c',
        'from zipfile import ZipFile; import sys,xml.etree.ElementTree as E; n={"x":"http://schemas.openxmlformats.org/spreadsheetml/2006/main"}; z=ZipFile(sys.argv[1]); assert z.testzip() is None; sheet=E.fromstring(z.read("xl/worksheets/sheet1.xml")); values=[p.text for p in sheet.findall(".//x:t",n)]; assert "1.0123456789012345678900" in values and "2023-11-14T22:13:20.000001Z" in values; assert len(sheet.findall(".//x:row",n))==5; assert not sheet.findall(".//x:f",n)', file]);
      assert.equal(result.status, 0, result.stderr.toString());
    }
  }
}

async function retainedSessionTests() {
  const authState = authFixture();
  const profile = join(temporary, 'persisted-browser');
  const options = { executablePath, locale: 'es-CO' };
  let context = await chromium.launchPersistentContext(profile, options);
  const openStorage = async page => {
    await gear(page).click();
    await account(page).click();
  };

  try {
    const first = context.pages()[0];
    await connect(first, authState);
    await first.goto(base + '/MonitorCardiaco/');
    await auth(first);
    const savedTheme = first.waitForResponse(response => response.url().endsWith('/functions/v1/monitor')
      && response.request().postDataJSON()?.action === 'theme');
    await first.getByLabel('Apariencia').selectOption('light');
    assert.equal((await savedTheme).status(), 200);

    const storageData = await first.evaluate(key => ({
      keys: Object.keys(localStorage),
      session: JSON.parse(localStorage.getItem(key)),
      sessionStorageKeys: Object.keys(sessionStorage),
    }), authStorage);
    assert.deepEqual(storageData.keys.sort(), [authStorage, 'monitor-cardiaco.theme'].sort());
    assert.deepEqual(storageData.sessionStorageKeys, []);
    assert(storageData.session.access_token && storageData.session.refresh_token);
    assert.equal(Object.hasOwn(storageData.session, 'user'), false);
    assert(!JSON.stringify(storageData).includes(authUser.email));
    assert(!JSON.stringify(storageData).includes('isolated-fixture'));
    assert(!JSON.stringify(storageData).includes('fixture-token'));

    // Hold the authorized snapshot while reopening the tab.
    let release;
    authState.waitForSession = new Promise(resolve => { release = resolve; });
    await first.close();
    const reopened = await context.newPage();
    await connect(reopened, authState);
    await reopened.goto(base + '/MonitorCardiaco/');
    await openStorage(reopened);
    assert.equal(await get(reopened, 'cloud-status').textContent(), 'Comprobando la sesión…');
    assert(await get(reopened, 'cloud-login').isHidden());
    release();
    authState.waitForSession = null;
    await get(reopened, 'cloud-account').waitFor();
    assert(await get(reopened, 'manage-data').isVisible());
    assert.equal(await reopened.getByLabel('Apariencia').inputValue(), 'light');
    assert.equal(await get(reopened, 'device-selection').getByText('Dispositivo de revisión').count(), 1);
    assert.equal(authState.logins, 1);
    await context.close();

    // Reopen the browser with the same on-disk profile.
    context = await chromium.launchPersistentContext(profile, options);
    const primary = context.pages()[0];
    await connect(primary, authState);
    await primary.goto(base + '/MonitorCardiaco/');
    await openStorage(primary);
    await get(primary, 'cloud-account').waitFor();
    assert.equal(authState.logins, 1);

    authState.snapshotUnavailable = true;
    await primary.reload();
    await openStorage(primary);
    await get(primary, 'cloud-retry').waitFor();
    assert(await get(primary, 'cloud-login').isHidden());
    assert(await primary.evaluate(key => localStorage.getItem(key) !== null, authStorage));
    authState.snapshotUnavailable = false;
    await get(primary, 'cloud-retry').click();
    await get(primary, 'cloud-account').waitFor();
    assert.equal(authState.logins, 1);

    const peer = await context.newPage();
    // Exercise the storage-event fallback used without BroadcastChannel.
    await peer.addInitScript(() => { window.BroadcastChannel = undefined; });
    await connect(peer, authState);
    await peer.goto(base + '/MonitorCardiaco/');
    await openStorage(peer);
    await get(peer, 'cloud-account').waitFor();
    await peer.getByRole('button', { name: 'Añadir dispositivo' }).click();
    await get(peer, 'device-form').getByLabel('API Token de Ubidots').fill('fixture-ephemeral-input');
    await get(primary, 'cloud-logout').click();
    for (const tab of [primary, peer]) {
      await tab.getByRole('button', { name: 'Iniciar sesión' }).waitFor();
      assert.equal(await tab.evaluate(key => localStorage.getItem(key), authStorage), null);
      assert.equal(await get(tab, 'device-selection').locator('option').count(), 1);
      assert(await get(tab, 'cloud-content').isHidden());
      assert.equal(await get(tab, 'device-form').locator('input[name="token"]').inputValue(), '');
    }
    await primary.getByLabel('Correo electrónico').fill(authUser.email);
    await primary.getByLabel('Contraseña de la cuenta').fill('isolated-fixture');
    await primary.getByRole('button', { name: 'Iniciar sesión' }).click();
    await get(peer, 'cloud-account').waitFor();
    assert.equal(await get(peer, 'device-selection').getByText('Dispositivo de revisión').count(), 1);
    assert.equal(authState.logins, 2);
  } finally {
    await context.close();
  }
}

async function refreshAndRevocationTests() {
  const authState = authFixture(150);
  const context = await browser.newContext({ locale: 'es-CO' });
  try {
    const page = await context.newPage();
    await page.clock.install();
    await connect(page, authState);
    await page.goto(base + '/MonitorCardiaco/');
    await auth(page);
    const firstRefreshToken = await page.evaluate(key => JSON.parse(localStorage.getItem(key)).refresh_token, authStorage);
    await page.clock.fastForward(75000);
    await page.waitForFunction(([key, previous]) => JSON.parse(localStorage.getItem(key))?.refresh_token !== previous,
      [authStorage, firstRefreshToken]);
    assert.equal(authState.refreshes, 1);
    assert.equal(authState.logins, 1);

    const expireAccessToken = () => page.evaluate(key => {
      const session = JSON.parse(localStorage.getItem(key));
      session.expires_at = Math.floor(Date.now() / 1000) - 10;
      localStorage.setItem(key, JSON.stringify(session));
    }, authStorage);
    await expireAccessToken();
    await page.reload();
    await gear(page).click();
    await account(page).click();
    await get(page, 'cloud-account').waitFor();
    assert.equal(authState.refreshes, 2);
    assert.equal(authState.logins, 1);

    // A revoked refresh token must return to signed-out state on startup.
    authState.revoked = true;
    await expireAccessToken();
    await page.reload();
    await gear(page).click();
    await account(page).click();
    await page.getByRole('button', { name: 'Iniciar sesión' }).waitFor();
    assert.equal(await page.evaluate(key => localStorage.getItem(key), authStorage), null);
    assert.equal(await get(page, 'device-selection').locator('option').count(), 1);
    assert(await get(page, 'manage-data').isHidden());

    // Also clear a session rejected by the server before its local expiry.
    authState.revoked = false;
    await page.getByLabel('Correo electrónico').fill(authUser.email);
    await page.getByLabel('Contraseña de la cuenta').fill('isolated-fixture');
    await page.getByRole('button', { name: 'Iniciar sesión' }).click();
    await get(page, 'cloud-account').waitFor();
    authState.revoked = true;
    await storage(page).click();
    await page.getByRole('button', { name: 'Iniciar sesión' }).waitFor();
    assert.equal(await page.evaluate(key => localStorage.getItem(key), authStorage), null);
  } finally {
    await context.close();
  }
}

try {
  const offline = await browser.newPage();
  const offlineErrors = [];
  offline.on('pageerror', error => offlineErrors.push(error.message));
  await offline.route('**/js/supabase-config.js', route => route.fulfill({
    contentType: 'text/javascript',
    body: "export const supabaseConfig = { url: '', publishableKey: '' };",
  }));
  await offline.goto(base + '/MonitorCardiaco/');
  await history(offline).click();
  assert.equal(await get(offline, 'history-message').textContent(), 'Supabase sin configurar.');
  await get(offline, 'close-history').click();
  await gear(offline).click();
  await offline.getByRole('button', { name: 'Añadir dispositivo' }).click();
  await offline.getByLabel('Nombre personalizado').fill('Local');
  assert(await offline.getByLabel('API Token de Ubidots').isHidden());
  await offline.getByRole('button', { name: 'Guardar dispositivo' }).click();
  await get(offline, 'device-form').waitFor({ state: 'hidden' });
  assert.equal(await offline.locator('[data-monitor="device"]').textContent(), 'Local');
  assert.deepEqual(offlineErrors, []);
  await offline.close();
  await retainedSessionTests();
  console.log('Sesión persistente tras cerrar pestaña y navegador; cierre sincronizado y limpieza de datos comprobados.');
  await refreshAndRevocationTests();
  console.log('Renovación automática en segundo plano y eliminación de sesión revocada comprobadas.');

  for (const [key, options, screenshot] of [
    ['pc', { viewport: { width: 1440, height: 900 } }, true],
    ['android', profiles['Pixel 7'], true],
    ['iphone', profiles['iPhone 15'], true],
    ['tableta', { viewport: { width: 768, height: 1024 }, isMobile: true, hasTouch: true }, false],
    ['horizontal', { viewport: { width: 667, height: 375 }, isMobile: true, hasTouch: true }, false],
    ['320', { viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true }, false],
  ]) {
    const { defaultBrowserType, ...profile } = options;
    const context = await browser.newContext({ ...profile, colorScheme: 'dark', locale: 'es-CO', timezoneId: 'America/Bogota' });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('requestfailed', request => {
      if (!request.failure()?.errorText.includes('ERR_ABORTED')) console.error('Solicitud de prueba fallida:', new URL(request.url()).pathname, request.failure()?.errorText);
    });
    page.on('console', entry => { if (['warning', 'error'].includes(entry.type())) { errors.push(entry.text()); console.error(entry.text()); } });
    const accountState = authFixture();
    await connect(page, accountState);
    await page.goto(base + '/MonitorCardiaco/');
    await gear(page).click();
    const appearance = page.getByLabel('Apariencia');
    assert.equal(await appearance.inputValue(), 'auto');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    await appearance.selectOption('dark');
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    await appearance.selectOption('light');
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    await get(page, 'close-settings').click();

    await auth(page);
    await page.reload();
    await gear(page).click();
    await account(page).click();
    await get(page, 'cloud-account').waitFor({ state: 'visible' });
    assert.equal(await get(page, 'cloud-account').textContent(), authUser.email);
    assert(await get(page, 'cloud-login').isHidden());
    assert(!accountState.actions.includes('statistics'));
    assert(await get(page, 'danger-zone').isHidden());

    await storage(page).click();
    await get(page, 'storage-overview').locator('dd').first().waitFor();
    assert.equal(await get(page, 'storage-overview').locator('dd').count(), 5);
    assert.match(await get(page, 'storage-overview').textContent(), /Estimado/);
    assert.equal(await get(page, 'storage-metrics').locator('dd').count(), 0);
    assert.equal(accountState.actions.filter(action => action === 'statistics').length, 1);
    assert(await get(page, 'archive-form').isHidden());
    assert(await noOverflow(page));

    if (screenshot) {
      for (const theme of ['light', 'dark']) {
        await appearance.selectOption(theme);
        await page.waitForFunction(expected => document.documentElement.dataset.theme === expected, theme);
        await account(page).evaluate(node => node.scrollIntoView({ block: 'start' }));
        await save(page, key + '-almacenamiento-' + theme);
      }
    }

    await advanced(page).click();
    await get(page, 'storage-metrics').locator('dd').first().waitFor();
    assert.match(await get(page, 'storage-metrics').textContent(), /No disponible/);
    assert.match(await get(page, 'storage-metrics').textContent(), /Bloques históricos/);
    assert(await get(page, 'archive-form').isVisible());
    await advanced(page).click();
    await advanced(page).click();
    assert.equal(accountState.actions.filter(action => action === 'statistics').length, 1);
    await Promise.all([
      page.waitForResponse(response => response.url() === project + '/functions/v1/monitor'
        && response.request().method() === 'POST' && response.request().postDataJSON()?.action === 'statistics'),
      get(page, 'storage-refresh').click(),
    ]);
    assert.equal(accountState.actions.filter(action => action === 'statistics').length, 2);
    await advanced(page).click();
    await manage(page).click();
    assert(await get(page, 'danger-title').isVisible());
    await manage(page).click();

    await get(page, 'close-settings').click();
    await consult(page);
    assert(await noOverflow(page));
    assert.equal(await get(page, 'history-rows').locator('tr').count(), 4);
    assert.match(await get(page, 'history-rows').innerText(), /Histórico/);
    assert.match(await get(page, 'history-rows').innerText(), /Reciente/);
    await get(page, 'history-count').click();
    await page.getByText('4 registros en el intervalo.').waitFor();
    if (key === 'pc') {
      await verifyDownloads(page);
      await page.locator('#history-variables').getByLabel('beta', { exact: true }).uncheck();
      await page.locator('#history-variables').getByLabel('gamma', { exact: true }).uncheck();
      await page.getByRole('button', { name: 'Consultar', exact: true }).click();
      await get(page, 'history-chart').waitFor();
      assert.equal(await get(page, 'history-chart').locator('circle').count(), 2);
    }

    await get(page, 'close-history').click();
    await gear(page).click();
    await appearance.selectOption('light');
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    assert(await noOverflow(page));
    await get(page, 'close-settings').click();
    await consult(page);
    assert(await noOverflow(page));
    await get(page, 'close-history').click();
    await gear(page).click();
    await get(page, 'cloud-logout').click();
    await page.getByRole('button', { name: 'Iniciar sesión' }).waitFor();
    assert.equal(await page.locator('[data-monitor="device"]').textContent(), 'Sin identificar');
    assert.deepEqual(await page.evaluate(() => ({ local: Object.keys(localStorage), session: Object.keys(sessionStorage) })),
      { local: ['monitor-cardiaco.theme'], session: [] });
    assert.deepEqual(errors, []);
    await context.close();
    console.log(key + ': temas, Auth, historial, métricas y diseño adaptable');
  }
  const adminPage = await browser.newPage({ locale: 'es-CO' });
  await connect(adminPage);
  await adminPage.goto(base + '/MonitorCardiaco/');
  await auth(adminPage);
  await manage(adminPage).click();
  assert.deepEqual(await get(adminPage, 'deletion-form').locator('select[name="mode"] option').evaluateAll(
    options => options.map(option => option.value),
  ), ['all', 'device', 'range', 'devices', 'reset']);
  await get(adminPage, 'deletion-form').getByLabel('Operación').selectOption('reset');
  await adminPage.getByRole('button', { name: 'Revisar el alcance' }).click();
  await get(adminPage, 'deletion-preview').waitFor();
  assert.match(await get(adminPage, 'deletion-preview').textContent(), /credenciales.*2/);
  assert.equal(await adminPage.getByLabel('Contraseña de eliminación').getAttribute('type'), 'password');
  await adminPage.getByLabel('Contraseña de eliminación').fill('incorrect');
  await adminPage.getByLabel('Escribe ELIMINAR para confirmar').fill('ELIMINAR');
  await adminPage.getByRole('button', { name: 'Confirmar eliminación' }).click();
  await adminPage.getByText('La contraseña de eliminación es incorrecta.').waitFor();
  await adminPage.getByLabel('Contraseña de eliminación').fill('isolated-test-password');
  await adminPage.getByRole('button', { name: 'Confirmar eliminación' }).click();
  await adminPage.getByText('Eliminación completada.', { exact: true }).waitFor();
  assert.equal(await adminPage.getByLabel('Apariencia').inputValue(), 'auto');
  assert.equal(await adminPage.getByLabel('Dispositivo en el monitor').locator('option').count(), 1);
  await adminPage.close();
  console.log('CSV y XLSX verificados en descargas de navegador. Confirmación y restablecimiento verificados con la cuenta de prueba.');

  const unselected = await db.request('connect-ubidots', {
    name: 'Medidor en segundo plano', token: 'fixture-browser-secondary',
  });
  assert.equal(unselected.status, 200);
  let liveDevice;
  for (const [label, options] of [['pc', {}], ['android', profiles['Pixel 7']], ['iphone', profiles['iPhone 15']]]) {
    const { defaultBrowserType, ...profile } = options;
    const context = await browser.newContext({ ...profile, locale: 'es-CO' });
    const page = await context.newPage();
    const authState = authFixture();
    await connect(page, authState);
    if (liveDevice) await db.pg.exec("update monitor_private.ubidots_sync set eligible_at = '-infinity'");
    await page.goto(base + '/MonitorCardiaco/');
    await auth(page);
    await get(page, 'add-device').click();
    assert.deepEqual(await get(page, 'device-form').locator('input').evaluateAll(inputs => inputs.map(input => input.name)),
      ['deviceName', 'token']);
    if (captures) await get(page, 'device-editor').screenshot({ path: join(captures, label + '-registro-ubidots.png'), animations: 'disabled' });
    if (!liveDevice) {
      await page.getByLabel('Nombre personalizado').fill('Medidor de prueba');
      await page.getByLabel('API Token de Ubidots').fill('fixture-browser-ubidots');
      await page.getByRole('button', { name: 'Conectar dispositivo' }).click();
      await get(page, 'device-form').waitFor({ state: 'hidden' });
      assert.match(await get(page, 'device-connection-status').textContent(), /Medidor de prueba · medidor1.*conectado correctamente/);
      liveDevice = await get(page, 'device-selection').inputValue();
      assert(liveDevice);
    } else {
      await get(page, 'cancel-device').click();
      await get(page, 'device-selection').selectOption(liveDevice);
    }
    await get(page, 'close-settings').click();
    await page.waitForFunction(() => document.querySelector('[data-monitor="bpm"]').textContent === '76');
    assert.equal(await get(page, 'beat-indicator').getAttribute('data-active'), 'true');
    assert.equal(await get(page, 'ppg-trace').locator('circle').count(), 2);
    assert(await get(page, 'ppg-note').isVisible());
    assert(await noOverflow(page));
    const { rows: [{ count }] } = await db.pg.query('select count(*)::int as count from public.monitor_recent where device_id = $1',
      [unselected.body.device]);
    assert.equal(count, 4);
    assert(!(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).includes('fixture-browser-ubidots'));
    if (label === 'pc') {
      await gear(page).click();
      await db.pg.exec("update monitor_private.ubidots_sync set eligible_at = '-infinity'");
      await get(page, 'validate-device').click();
      await page.getByText('Medidor de prueba · medidor1. Conexión verificada.').waitFor();
      await page.close();
      const reopened = await context.newPage();
      await connect(reopened, authState);
      await reopened.goto(base + '/MonitorCardiaco/');
      await gear(reopened).click();
      await get(reopened, 'device-selection').selectOption(liveDevice);
      assert.match(await get(reopened, 'selected-device-status').textContent(), /medidor1/);
      assert.equal(authState.logins, 1);
      assert.equal(authState.actions.filter(action => action === 'connect-ubidots').length, 1);
    }
    await context.close();
    console.log(label + ': registro y visualización BPM, BEAT y PPG con Ubidots simulado');
  }

  const emptyDevice = await db.request('connect-ubidots', { name: 'Medidor sin mediciones', token: 'fixture-browser-empty' });
  assert.equal(emptyDevice.status, 200);
  const emptyPage = await browser.newPage({ locale: 'es-CO' });
  await connect(emptyPage);
  await emptyPage.goto(base + '/MonitorCardiaco/');
  await auth(emptyPage);
  await get(emptyPage, 'device-selection').selectOption(emptyDevice.body.device);
  const emptyStatus = get(emptyPage, 'selected-device-status');
  await emptyPage.waitForFunction(() => /Esperando datos.*recuperación del historial sigue pendiente/.test(
    document.querySelector('#selected-device-status').textContent));
  assert.doesNotMatch(await emptyStatus.textContent(), /permiso|rechazado|error de conexión/i);
  await emptyPage.close();
  console.log('Lecturas recientes vacías con 403003 histórico mantienen Esperando datos.');
} finally {
  await browser.close();
  await db.pg.close();
  await new Promise(resolve => server.close(resolve));
}

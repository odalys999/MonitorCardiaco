import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium, devices as profiles } from 'playwright';
import { fixture, origin, project, publicKey, stamp } from './fixture.mjs';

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
const db = await fixture();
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

async function connect(page) {
  await page.route('**/js/supabase-config.js', route => route.fulfill({
    contentType: 'text/javascript',
    body: 'export const supabaseConfig = ' + JSON.stringify({ url: project, publishableKey: publicKey }),
  }));
  await page.route(project + '/**', async route => {
    const req = route.request();
    const cors = { 'Access-Control-Allow-Origin': base, 'Access-Control-Allow-Headers': 'content-type, apikey, authorization',
      'Access-Control-Allow-Methods': 'POST, OPTIONS' };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (req.url().includes('/auth/v1/token')) {
      return route.fulfill({ status: 200, json: { access_token: 'authorized-owner', refresh_token: 'fixture-refresh', expires_in: 3600 }, headers: cors });
    }
    if (req.url().includes('/auth/v1/logout')) return route.fulfill({ status: 204, headers: cors });
    const upstreamHeaders = new Headers(await req.allHeaders());
    upstreamHeaders.set('Origin', origin);
    const result = await db.handle(new Request(req.url(), { method: req.method(),
      headers: upstreamHeaders, body: req.postData() }));
    return route.fulfill({ status: result.status, body: await result.text(), headers: { ...cors, 'Content-Type': 'application/json' } });
  });
}

const get = (page, id) => page.locator('#' + id);
const gear = page => page.getByRole('button', { name: 'Configuración', exact: true });
const storage = page => page.getByText('Almacenamiento', { exact: true });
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
  await storage(page).click();
  await page.getByLabel('Correo electrónico').fill('review@example.test');
  await page.getByLabel('Contraseña de la cuenta').fill('isolated-fixture');
  await page.getByRole('button', { name: 'Iniciar sesión' }).click();
  try {
    await get(page, 'cloud-content').waitFor({ state: 'visible', timeout: 5000 });
  } catch (error) {
    console.error('Estado del formulario de acceso:', await get(page, 'cloud-message').textContent());
    throw error;
  }
  await get(page, 'storage-metrics').locator('dd').first().waitFor();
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
  await offline.getByLabel('API Token de Ubidots').fill('fixture-local');
  await offline.getByLabel('Identificador del dispositivo en Ubidots').fill('local');
  for (const number of [1, 2, 3]) await offline.getByLabel('Variable ' + number).fill('var-' + number);
  await offline.getByRole('button', { name: 'Guardar dispositivo' }).click();
  await get(offline, 'device-form').waitFor({ state: 'hidden' });
  assert.equal(await offline.locator('[data-monitor="device"]').textContent(), 'Local');
  assert.deepEqual(offlineErrors, []);
  await offline.close();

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
    await connect(page);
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
    if (key === 'pc') {
      await appearance.selectOption('dark');
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    }
    assert(await noOverflow(page));
    assert.match(await get(page, 'storage-metrics').textContent(), /No disponible/);
    if (screenshot) {
      await get(page, 'storage-settings').locator('summary').evaluate(node => node.scrollIntoView({ block: 'start' }));
      await save(page, key + '-almacenamiento');
      await get(page, 'danger-title').evaluate(node => node.scrollIntoView({ block: 'start' }));
      await save(page, key + '-zona-de-peligro');
    }

    await get(page, 'close-settings').click();
    await consult(page);
    assert(await noOverflow(page));
    assert.equal(await get(page, 'history-rows').locator('tr').count(), 4);
    assert.match(await get(page, 'history-rows').innerText(), /Histórico/);
    assert.match(await get(page, 'history-rows').innerText(), /Reciente/);
    await get(page, 'history-count').click();
    await page.getByText('4 registros en el intervalo.').waitFor();
    if (screenshot) await save(page, key + '-historial');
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
} finally {
  await browser.close();
  await db.pg.close();
  await new Promise(resolve => server.close(resolve));
}

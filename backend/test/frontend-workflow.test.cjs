'use strict';

/**
 * Safe local frontend workflow against PGlite + the built SPA.
 * Does not use Neon or Vercel.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, test } = require('node:test');

const TEST_PORT = 55433;
const TEST_URL = `postgresql://postgres:postgres@127.0.0.1:${TEST_PORT}/postgres`;

process.env.NODE_ENV = 'test';
delete process.env.VERCEL;
delete process.env.VERCEL_ENV;
process.env.JWT_SECRET = 'frontend-workflow-test-secret';
process.env.DATABASE_SSL = 'false';
process.env.DATABASE_URL = TEST_URL;
process.env.POSTGRES_URL = TEST_URL;
process.env.POSTGRES_PRISMA_URL = TEST_URL;
process.env.DATABASE_URL_UNPOOLED = TEST_URL;
process.env.POSTGRES_URL_NON_POOLING = TEST_URL;

if (/neon\.tech|InvoiceProDb/i.test(process.env.DATABASE_URL)) {
  throw new Error('Refusing to run frontend workflow tests against production');
}

let pglite;
let socketServer;
let app;
let db;
let httpServer;
let port;

async function request(method, path, { token, body } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json, text };
}

before(async () => {
  const { PGlite } = require('@electric-sql/pglite');
  const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
  pglite = await PGlite.create();
  await pglite.waitReady;
  socketServer = new PGLiteSocketServer({
    db: pglite,
    port: TEST_PORT,
    host: '127.0.0.1',
    maxConnections: 10,
  });
  await socketServer.start();
  ({ app } = require('../src/app'));
  const { ensureMigrated } = require('../src/app');
  db = require('../src/db');
  await ensureMigrated();
  httpServer = await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
  port = httpServer.address().port;
});

after(async () => {
  if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
  if (db) {
    await db.destroy();
    if (db.migrateDb && db.migrateDb !== db) await db.migrateDb.destroy();
  }
  if (socketServer) await socketServer.stop();
  if (pglite) await pglite.close();
});

test('built SPA includes catalogue, archive, and legacy invoice copy', () => {
  const dist = path.join(__dirname, '../../frontend/dist');
  const html = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
  assert.match(html, /assets\/index-.*\.js/);
  const assets = fs.readdirSync(path.join(dist, 'assets'));
  const bundleName = assets.find((name) => name.startsWith('index-') && name.endsWith('.js'));
  assert.ok(bundleName, 'frontend bundle missing; run npm --prefix frontend run build');
  const bundle = fs.readFileSync(path.join(dist, 'assets', bundleName), 'utf8');
  assert.match(bundle, /Search catalogue by name or SKU/);
  assert.match(bundle, /Custom item \/ service/);
  assert.match(bundle, /Item archived/);
  assert.match(bundle, /Unarchive/);
  assert.match(bundle, /No archived products/);
  assert.match(bundle, /reserved at issue time/);
  assert.match(bundle, /Admin Dashboard/);
  assert.match(bundle, /Access denied/);
  assert.doesNotMatch(bundle, /ADMIN_EMAIL/);
  assert.match(bundle, /Quick Sale/);
  assert.match(bundle, /Stock adjustment/);
  assert.match(bundle, /Top Selling Product/);
  assert.match(bundle, /Top Revenue Product/);
  assert.match(bundle, /Total Units Sold/);
});

test('local SPA is served and the UI API workflow creates, pays, archives, and cancels', async () => {
  const page = await request('GET', '/login');
  assert.equal(page.status, 200);
  assert.match(page.text, /<div id="root">/);

  const signup = await request('POST', '/api/auth/signup', {
    body: {
      email: 'ui@example.com',
      password: 'Testpass1',
      confirm_password: 'Testpass1',
      business_name: 'UI Shop',
      business_type: 'shoe_repair',
      phone: '0766666666',
    },
  });
  assert.equal(signup.status, 201, signup.json?.error);
  assert.equal(signup.json.user.is_admin, false);
  await db('users').where({ id: signup.json.user.id }).update({ subscription_tier: 'basic' });
  const token = signup.json.token;
  const adminDenied = await request('GET', '/api/admin/summary', { token });
  assert.equal(adminDenied.status, 403);
  assert.equal(adminDenied.json.totals, undefined);

  const customer = await request('POST', '/api/customers', {
    token,
    body: { name: 'UI Customer', phone: '0766666001' },
  });
  const inventoryPage = await request('POST', '/api/inventory', {
    token,
    body: {
      name: 'UI polish',
      sku: 'UI-POL',
      description: 'Shown in catalogue search',
      unit_price: 120,
      quantity_in_stock: 6,
      reorder_level: 1,
      unit_type: 'bottle',
    },
  });
  assert.equal(inventoryPage.status, 201, inventoryPage.json?.error);

  const catalogue = await request('GET', '/api/inventory?search=UI-POL', { token });
  assert.equal(catalogue.json.items[0].description, 'Shown in catalogue search');
  const productId = catalogue.json.items[0].id;

  const created = await request('POST', '/api/invoices', {
    token,
    body: {
      customer_id: customer.json.customer.id,
      items: [
        {
          description: catalogue.json.items[0].description,
          quantity: 2,
          unit_price: catalogue.json.items[0].unit_price,
          sku: catalogue.json.items[0].sku,
          inventory_item_id: productId,
        },
        { description: 'Custom stitching', quantity: 1, unit_price: 200 },
      ],
    },
  });
  assert.equal(created.status, 201, created.json?.error);
  assert.equal(created.json.invoice.stock_mode, 'on_issue');
  assert.equal(created.json.invoice.stock_applied, true);

  const afterCreate = await request('GET', '/api/inventory', { token });
  assert.equal(afterCreate.json.items.find((row) => row.id === productId).quantity_in_stock, 4);

  const paid = await request('PUT', `/api/invoices/${created.json.invoice.id}/mark-paid`, {
    token,
    body: { payment_method: 'mpesa' },
  });
  assert.equal(paid.status, 200);
  const afterPay = await request('GET', '/api/inventory', { token });
  assert.equal(afterPay.json.items.find((row) => row.id === productId).quantity_in_stock, 4);

  const archived = await request('POST', `/api/inventory/${productId}/archive`, { token });
  assert.equal(archived.status, 200, archived.json?.error);
  assert.equal(archived.json.archived, true);

  const hidden = await request('GET', '/api/inventory', { token });
  assert.ok(!hidden.json.items.some((row) => row.id === productId));

  const shown = await request('GET', '/api/inventory?archived=true', { token });
  assert.equal(shown.json.items.find((row) => row.id === productId).archived, true);

  const history = await request('GET', `/api/invoices/${created.json.invoice.id}`, { token });
  assert.equal(history.json.items[0].product_archived, true);
  assert.equal(history.json.items[0].inventory_item_id, productId);

  const unarchived = await request('POST', `/api/inventory/${productId}/restore`, { token });
  assert.equal(unarchived.json.archived, false);
  const activeAgain = await request('GET', '/api/inventory', { token });
  assert.equal(activeAgain.json.items.find((row) => row.id === productId).quantity_in_stock, 4);

  const rearchive = await request('POST', `/api/inventory/${productId}/archive`, { token });
  assert.equal(rearchive.json.archived, true);

  const cancel = await request('POST', `/api/invoices/${created.json.invoice.id}/cancel`, { token });
  assert.equal(cancel.status, 200);
  const restored = await request('GET', '/api/inventory?include_archived=true', { token });
  assert.equal(restored.json.items.find((row) => row.id === productId).quantity_in_stock, 6);
  assert.equal(restored.json.items.find((row) => row.id === productId).archived, true);
});

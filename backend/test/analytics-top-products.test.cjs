'use strict';

/**
 * Top selling product ranks by units sold, not revenue.
 * Isolated PGlite. Refuses Neon / production.
 */
const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');

const TEST_PORT = 55436;
const TEST_URL = `postgresql://postgres:postgres@127.0.0.1:${TEST_PORT}/postgres`;

function assertSafeTestDatabase(url) {
  if (!url) throw new Error('DATABASE_URL is required for tests');
  if (/neon\.tech|vercel-storage|render\.com|InvoiceProDb/i.test(url)) {
    throw new Error('Refusing to run tests against the production database');
  }
  if (!/127\.0\.0\.1:55436|localhost:55436/.test(url)) {
    throw new Error(`Unexpected test DATABASE_URL: ${url}`);
  }
}

process.env.NODE_ENV = 'test';
process.env.VERCEL = '1';
process.env.JWT_SECRET = 'analytics-top-products-test-secret';
process.env.DATABASE_SSL = 'false';
process.env.DATABASE_URL = TEST_URL;
process.env.POSTGRES_URL = TEST_URL;
process.env.POSTGRES_PRISMA_URL = TEST_URL;
process.env.DATABASE_URL_UNPOOLED = TEST_URL;
process.env.POSTGRES_URL_NON_POOLING = TEST_URL;
delete process.env.FRONTEND_URL;

assertSafeTestDatabase(process.env.DATABASE_URL);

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
  return { status: res.status, json };
}

async function signup(overrides) {
  const res = await request('POST', '/api/auth/signup', {
    body: {
      email: 'analytics@example.com',
      password: 'Testpass1',
      confirm_password: 'Testpass1',
      business_name: 'Analytics Shop',
      business_type: 'hardware',
      phone: '0714000001',
      ...overrides,
    },
  });
  assert.equal(res.status, 201, res.json?.error || 'signup failed');
  return res.json;
}

async function basic(overrides) {
  const signed = await signup(overrides);
  await db('users').where({ id: signed.user.id }).update({ subscription_tier: 'basic' });
  return signed;
}

async function addProduct(token, body) {
  const res = await request('POST', '/api/inventory', {
    token,
    body: {
      name: 'Widget',
      sku: 'W-1',
      unit_price: 100,
      quantity_in_stock: 200,
      reorder_level: 1,
      unit_type: 'piece',
      ...body,
    },
  });
  assert.equal(res.status, 201, res.json?.error);
  return res.json.item;
}

async function addCustomer(token, body) {
  const res = await request('POST', '/api/customers', {
    token,
    body: { name: 'Buyer', phone: '0714999001', ...body },
  });
  assert.equal(res.status, 201, res.json?.error);
  return res.json.customer;
}

async function createInvoice(token, customerId, items, extras = {}) {
  const res = await request('POST', '/api/invoices', {
    token,
    body: {
      customer_id: customerId,
      payment_method: 'cash',
      items,
      ...extras,
    },
  });
  assert.equal(res.status, 201, res.json?.error);
  return res.json;
}

async function stockOf(token, id) {
  const res = await request('GET', '/api/inventory', { token });
  return res.json.items.find((row) => row.id === id);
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
    maxConnections: 12,
  });
  await socketServer.start();
  assertSafeTestDatabase(process.env.DATABASE_URL);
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

test('top selling product uses units sold, not revenue', async () => {
  const { token } = await basic({ email: 'units@example.com', phone: '0714000101' });
  const customer = await addCustomer(token, { phone: '0714001101' });
  const laptop = await addProduct(token, {
    name: 'Laptop',
    sku: 'LAP-1',
    unit_price: 50000,
    quantity_in_stock: 10,
  });
  const mouse = await addProduct(token, {
    name: 'Mouse',
    sku: 'MOU-1',
    unit_price: 500,
    quantity_in_stock: 200,
  });
  const keyboard = await addProduct(token, {
    name: 'Keyboard',
    sku: 'KEY-1',
    unit_price: 2000,
    quantity_in_stock: 80,
  });

  await createInvoice(token, customer.id, [
    { description: 'Laptop', quantity: 2, unit_price: 50000, sku: 'LAP-1', inventory_item_id: laptop.id },
  ]);
  await createInvoice(token, customer.id, [
    { description: 'Mouse', quantity: 30, unit_price: 500, sku: 'MOU-1', inventory_item_id: mouse.id },
  ]);
  await createInvoice(token, customer.id, [
    { description: 'Mouse', quantity: 20, unit_price: 500, sku: 'MOU-1', inventory_item_id: mouse.id },
    { description: 'Keyboard', quantity: 20, unit_price: 2000, sku: 'KEY-1', inventory_item_id: keyboard.id },
  ]);

  const mouseStock = await stockOf(token, mouse.id);
  const analytics = await request('GET', '/api/analytics/top-products?range=month', { token });
  assert.equal(analytics.status, 200, analytics.json?.error);
  assert.equal(analytics.json.upgrade_required, false);
  assert.equal(analytics.json.top_selling_product.name, 'Mouse');
  assert.equal(analytics.json.top_selling_product.sku, 'MOU-1');
  assert.equal(analytics.json.top_selling_product.units_sold, 50);
  assert.equal(analytics.json.top_selling_product.revenue, 25000);
  assert.equal(analytics.json.top_revenue_product.name, 'Laptop');
  assert.equal(analytics.json.top_revenue_product.units_sold, 2);
  assert.equal(analytics.json.top_revenue_product.revenue, 100000);
  assert.equal(analytics.json.total_units_sold, 72);
  assert.equal(analytics.json.products[0].name, 'Mouse');
  assert.equal(analytics.json.products[0].units_sold, 50);

  const after = await stockOf(token, mouse.id);
  assert.equal(after.quantity_in_stock, mouseStock.quantity_in_stock);
});

test('cancelled invoices and custom lines are excluded', async () => {
  const { token } = await basic({ email: 'cancel@example.com', phone: '0714000102' });
  const customer = await addCustomer(token, { phone: '0714001102' });
  const mouse = await addProduct(token, { name: 'Mouse', sku: 'MOU-2', unit_price: 500, quantity_in_stock: 300 });
  const laptop = await addProduct(token, { name: 'Laptop', sku: 'LAP-2', unit_price: 40000, quantity_in_stock: 5 });

  await createInvoice(token, customer.id, [
    { description: 'Mouse', quantity: 10, unit_price: 500, inventory_item_id: mouse.id },
  ]);
  const cancelled = await createInvoice(token, customer.id, [
    { description: 'Mouse', quantity: 80, unit_price: 500, inventory_item_id: mouse.id },
  ]);
  const cancel = await request('POST', `/api/invoices/${cancelled.invoice.id}/cancel`, { token });
  assert.equal(cancel.status, 200, cancel.json?.error);
  await createInvoice(token, customer.id, [
    { description: 'Custom repair', quantity: 1, unit_price: 90000 },
    { description: 'Laptop', quantity: 1, unit_price: 40000, inventory_item_id: laptop.id },
  ]);

  const analytics = await request('GET', '/api/analytics/top-products?range=year', { token });
  assert.equal(analytics.status, 200);
  assert.equal(analytics.json.top_selling_product.name, 'Mouse');
  assert.equal(analytics.json.top_selling_product.units_sold, 10);
  assert.equal(analytics.json.top_revenue_product.name, 'Laptop');
  assert.equal(analytics.json.total_units_sold, 11);
  const names = analytics.json.products.map((row) => row.name);
  assert.equal(names.includes('Custom repair'), false);
});

test('date range excludes sales outside the selected period', async () => {
  const { token } = await basic({ email: 'dates@example.com', phone: '0714000103' });
  const customer = await addCustomer(token, { phone: '0714001103' });
  const mouse = await addProduct(token, { name: 'Mouse', sku: 'MOU-3', unit_price: 400, quantity_in_stock: 50 });
  const keyboard = await addProduct(token, { name: 'Keyboard', sku: 'KEY-3', unit_price: 1500, quantity_in_stock: 50 });

  const oldInvoice = await createInvoice(token, customer.id, [
    { description: 'Mouse', quantity: 12, unit_price: 400, inventory_item_id: mouse.id },
  ]);
  await db('invoices').where({ id: oldInvoice.invoice.id }).update({ created_at: new Date('2024-01-15T10:00:00.000Z') });

  await createInvoice(token, customer.id, [
    { description: 'Keyboard', quantity: 3, unit_price: 1500, inventory_item_id: keyboard.id },
  ]);

  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const lastDay = String(new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate()).padStart(2, '0');
  const filtered = await request(
    'GET',
    `/api/analytics/top-products?from=${now.getFullYear()}-${month}-01&to=${now.getFullYear()}-${month}-${lastDay}`,
    { token }
  );
  assert.equal(filtered.status, 200);
  assert.equal(filtered.json.top_selling_product.name, 'Keyboard');
  assert.equal(filtered.json.top_selling_product.units_sold, 3);
  assert.equal(filtered.json.total_units_sold, 3);

  const historic = await request(
    'GET',
    '/api/analytics/top-products?from=2024-01-01&to=2024-01-31',
    { token }
  );
  assert.equal(historic.json.top_selling_product.name, 'Mouse');
  assert.equal(historic.json.top_selling_product.units_sold, 12);
});

test('quick sales combine with invoices and free plans stay locked', async () => {
  const { token } = await basic({ email: 'quick@example.com', phone: '0714000104' });
  const customer = await addCustomer(token, { phone: '0714001104' });
  const mouse = await addProduct(token, { name: 'Mouse', sku: 'MOU-4', unit_price: 500, quantity_in_stock: 40 });
  const laptop = await addProduct(token, { name: 'Laptop', sku: 'LAP-4', unit_price: 30000, quantity_in_stock: 4 });

  await createInvoice(token, customer.id, [
    { description: 'Mouse', quantity: 2, unit_price: 500, inventory_item_id: mouse.id },
  ]);
  const sale = await request('POST', '/api/quick-sales', {
    token,
    body: {
      client_request_id: 'analytics-qs-1',
      payment_method: 'cash',
      items: [{ inventory_item_id: mouse.id, quantity: 5 }],
    },
  });
  assert.equal(sale.status, 201, sale.json?.error);
  await createInvoice(token, customer.id, [
    { description: 'Laptop', quantity: 1, unit_price: 30000, inventory_item_id: laptop.id },
  ]);

  const analytics = await request('GET', '/api/analytics/top-products', { token });
  assert.equal(analytics.json.top_selling_product.name, 'Mouse');
  assert.equal(analytics.json.top_selling_product.units_sold, 7);
  assert.equal(analytics.json.top_revenue_product.name, 'Laptop');
  assert.equal(analytics.json.total_units_sold, 8);

  const free = await signup({ email: 'free-analytics@example.com', phone: '0714000105' });
  const locked = await request('GET', '/api/analytics/top-products', { token: free.token });
  assert.equal(locked.status, 200);
  assert.equal(locked.json.upgrade_required, true);
  assert.equal(locked.json.top_selling_product, null);
  assert.equal(locked.json.total_units_sold, 0);
});

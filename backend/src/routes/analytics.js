const express = require('express');
const db = require('../db');
const { requireAuth, requireEmailVerified } = require('../middleware/auth');
const { hasFeature } = require('../utils/features');
const { excludeCancelled } = require('../utils/stock');

const router = express.Router();
router.use(requireAuth);
router.use(requireEmailVerified);

function endOfDay(date) {
  const next = new Date(date);
  next.setHours(23, 59, 59, 999);
  return next;
}

function dateRange(query) {
  const range = String(query.period || query.range || 'month').trim();
  const from = query.from ? new Date(query.from) : null;
  let to = query.to ? new Date(query.to) : null;
  if (to && !Number.isNaN(to.getTime()) && /^\d{4}-\d{2}-\d{2}$/.test(String(query.to || '').trim())) {
    to = endOfDay(to);
  }

  if (from && !Number.isNaN(from.getTime()) && to && !Number.isNaN(to.getTime())) {
    return { from, to };
  }
  if (range === '3months') {
    const start = new Date();
    start.setMonth(start.getMonth() - 3);
    start.setHours(0, 0, 0, 0);
    return { from: start, to: new Date() };
  }
  if (range === 'week') {
    const start = new Date();
    const day = start.getDay();
    const diff = day === 0 ? 6 : day - 1;
    start.setDate(start.getDate() - diff);
    start.setHours(0, 0, 0, 0);
    return { from: start, to: new Date() };
  }
  if (range === '30days' || range === 'last30') {
    const start = new Date();
    start.setDate(start.getDate() - 30);
    start.setHours(0, 0, 0, 0);
    return { from: start, to: new Date() };
  }
  if (range === 'year') {
    const start = new Date();
    start.setMonth(0, 1);
    start.setHours(0, 0, 0, 0);
    return { from: start, to: new Date() };
  }

  const start = new Date();
  start.setDate(1);
  start.setHours(0, 0, 0, 0);
  return { from: start, to: new Date() };
}

router.get('/dashboard', async (req, res, next) => {
  try {
    const userId = req.user.id;
    const monthStartSql = "DATE_TRUNC('month', NOW())";

    const monthStats = await excludeCancelled(db('invoices').where({ user_id: userId }))
      .andWhereRaw(`created_at >= ${monthStartSql}`)
      .select(db.raw('COALESCE(SUM(total_kes), 0) as revenue'), db.raw('COUNT(*) as invoice_count'))
      .first();
    const quickMonth = await db('quick_sales')
      .where({ user_id: userId })
      .whereNull('reversed_at')
      .andWhereRaw(`created_at >= ${monthStartSql}`)
      .select(db.raw('COALESCE(SUM(total_kes), 0) as revenue'), db.raw('COUNT(*) as sale_count'))
      .first();
    const todayStats = await excludeCancelled(db('invoices').where({ user_id: userId }))
      .andWhereRaw("created_at >= DATE_TRUNC('day', NOW())")
      .count('* as count')
      .first();
    const customerStats = await db('customers').where({ user_id: userId }).count('* as count').first();
    const repeatStats = await excludeCancelled(
      db('invoices as i')
      .join('customers as c', 'c.id', 'i.customer_id')
      .where('i.user_id', userId)
      .andWhereRaw(`i.created_at >= ${monthStartSql}`),
      'i'
    )
      .select(
        db.raw('COALESCE(SUM(i.total_kes), 0) as total_revenue'),
        db.raw('COALESCE(SUM(CASE WHEN c.visit_count > 1 THEN i.total_kes ELSE 0 END), 0) as repeat_revenue')
      )
      .first();
    const recentInvoices = await excludeCancelled(
      db('invoices as i')
      .join('customers as c', 'c.id', 'i.customer_id')
      .where('i.user_id', userId)
      .select('i.*', 'c.name as customer_name', 'c.phone as customer_phone'),
      'i'
    )
      .orderBy('i.created_at', 'desc')
      .limit(10);
    const recentCustomers = await db('customers')
      .where({ user_id: userId })
      .orderBy('created_at', 'desc')
      .limit(10);

    const totalRevenue = Number(repeatStats.total_revenue || 0);
    const repeatRevenue = Number(repeatStats.repeat_revenue || 0);
    const repeatRate = totalRevenue > 0 ? Math.round((repeatRevenue / totalRevenue) * 100) : 0;
    const vatStats = await excludeCancelled(db('invoices').where({ user_id: userId }))
      .andWhereRaw(`created_at >= ${monthStartSql}`)
      .select(db.raw('COALESCE(SUM(vat_amount_kes), 0) as vat'))
      .first();

    const invoiceRevenue = Number(monthStats.revenue || 0);
    const quickSaleRevenue = Number(quickMonth?.revenue || 0);
    return res.json({
      monthly_revenue: invoiceRevenue + quickSaleRevenue,
      invoice_revenue: invoiceRevenue,
      quick_sale_revenue: quickSaleRevenue,
      invoices_this_month: Number(monthStats.invoice_count || 0),
      quick_sales_this_month: Number(quickMonth?.sale_count || 0),
      invoices_today: Number(todayStats.count || 0),
      total_customers: Number(customerStats.count || 0),
      repeat_customer_rate: repeatRate,
      vat_this_month: Number(vatStats?.vat || 0),
      recent_invoices: recentInvoices.map((invoice) => ({
        ...invoice,
        total_kes: Number(invoice.total_kes),
        paid_amount: Number(invoice.paid_amount || 0),
      })),
      recent_customers: recentCustomers.map((customer) => ({
        ...customer,
        total_spent_kes: Number(customer.total_spent_kes || 0),
        visit_count: Number(customer.visit_count || 0),
        is_repeat: Number(customer.visit_count || 0) > 1,
      })),
    });
  } catch (err) {
    return next(err);
  }
});

router.get('/revenue', async (req, res, next) => {
  try {
    const { from, to } = dateRange(req.query);
    const [invoiceRows, quickRows] = await Promise.all([
      excludeCancelled(db('invoices').where({ user_id: req.user.id }))
        .andWhere('created_at', '>=', from)
        .andWhere('created_at', '<=', to)
        .select(db.raw('DATE(created_at) as day'), db.raw('COALESCE(SUM(total_kes), 0) as revenue'))
        .groupByRaw('DATE(created_at)')
        .orderBy('day', 'asc'),
      db('quick_sales')
        .where({ user_id: req.user.id })
        .whereNull('reversed_at')
        .andWhere('created_at', '>=', from)
        .andWhere('created_at', '<=', to)
        .select(db.raw('DATE(created_at) as day'), db.raw('COALESCE(SUM(total_kes), 0) as revenue'))
        .groupByRaw('DATE(created_at)')
        .orderBy('day', 'asc'),
    ]);

    const byDay = new Map();
    for (const row of invoiceRows) {
      const day = String(row.day).slice(0, 10);
      byDay.set(day, {
        day,
        invoice_revenue: Number(row.revenue || 0),
        quick_sale_revenue: 0,
      });
    }
    for (const row of quickRows) {
      const day = String(row.day).slice(0, 10);
      const current = byDay.get(day) || { day, invoice_revenue: 0, quick_sale_revenue: 0 };
      current.quick_sale_revenue = Number(row.revenue || 0);
      byDay.set(day, current);
    }
    const days = [...byDay.values()]
      .sort((a, b) => String(a.day).localeCompare(String(b.day)))
      .map((row) => ({
        ...row,
        revenue: Number(row.invoice_revenue || 0) + Number(row.quick_sale_revenue || 0),
      }));

    return res.json({
      from,
      to,
      days,
    });
  } catch (err) {
    return next(err);
  }
});

function serializeCatalogueProduct(row) {
  const unitsSold = Number(row.units_sold || 0);
  const revenue = Number(row.revenue || 0);
  const name = String(row.name || row.product_name || '').trim();
  return {
    inventory_item_id: row.inventory_item_id,
    name,
    sku: row.sku || null,
    service: name,
    units_sold: unitsSold,
    count: unitsSold,
    revenue,
  };
}

router.get('/top-products', async (req, res, next) => {
  try {
    if (!hasFeature(req.user, 'top_products')) {
      return res.json({
        products: [],
        top_selling_product: null,
        top_revenue_product: null,
        total_units_sold: 0,
        upgrade_required: true,
      });
    }

    const { from, to } = dateRange(req.query);
    const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 20);
    const [invoiceRows, quickRows] = await Promise.all([
      excludeCancelled(
        db('invoice_items as ii')
          .join('invoices as i', 'i.id', 'ii.invoice_id')
          .join('invoice_to_inventory as l', 'l.invoice_item_id', 'ii.id')
          .leftJoin('inventory_items as inv', 'inv.id', 'l.inventory_item_id')
          .where('i.user_id', req.user.id)
          .andWhere('i.created_at', '>=', from)
          .andWhere('i.created_at', '<=', to)
          .where(function wherePhysical() {
            this.whereNull('inv.unit_type').orWhereNot('inv.unit_type', 'service');
          }),
        'i'
      )
        .select(
          'l.inventory_item_id',
          db.raw('COALESCE(inv.name, ii.description) as name'),
          db.raw('COALESCE(inv.sku, ii.sku) as sku')
        )
        .sum({ units_sold: 'ii.quantity' })
        .sum({ revenue: 'ii.total_kes' })
        .groupByRaw('l.inventory_item_id, COALESCE(inv.name, ii.description), COALESCE(inv.sku, ii.sku)'),
      db('quick_sale_items as qsi')
        .join('quick_sales as qs', 'qs.id', 'qsi.quick_sale_id')
        .leftJoin('inventory_items as inv', 'inv.id', 'qsi.inventory_item_id')
        .where('qs.user_id', req.user.id)
        .whereNull('qs.reversed_at')
        .whereNotNull('qsi.inventory_item_id')
        .andWhere('qs.created_at', '>=', from)
        .andWhere('qs.created_at', '<=', to)
        .where(function wherePhysical() {
          this.whereNull('inv.unit_type').orWhereNot('inv.unit_type', 'service');
        })
        .select(
          'qsi.inventory_item_id',
          db.raw('COALESCE(inv.name, qsi.product_name) as name'),
          db.raw('COALESCE(inv.sku, qsi.sku) as sku')
        )
        .sum({ units_sold: 'qsi.quantity' })
        .sum({ revenue: 'qsi.total_kes' })
        .groupByRaw('qsi.inventory_item_id, COALESCE(inv.name, qsi.product_name), COALESCE(inv.sku, qsi.sku)'),
    ]);

    const combined = new Map();
    for (const row of [...invoiceRows, ...quickRows]) {
      const id = String(row.inventory_item_id);
      const current = combined.get(id) || {
        inventory_item_id: row.inventory_item_id,
        name: row.name,
        sku: row.sku || null,
        units_sold: 0,
        revenue: 0,
      };
      current.units_sold += Number(row.units_sold || 0);
      current.revenue += Number(row.revenue || 0);
      if (!current.name && row.name) current.name = row.name;
      if (!current.sku && row.sku) current.sku = row.sku;
      combined.set(id, current);
    }

    const all = [...combined.values()].map(serializeCatalogueProduct);
    const totalUnitsSold = all.reduce((sum, row) => sum + row.units_sold, 0);
    const byUnits = [...all].sort((a, b) => b.units_sold - a.units_sold || b.revenue - a.revenue);
    const byRevenue = [...all].sort((a, b) => b.revenue - a.revenue || b.units_sold - a.units_sold);
    const products = byUnits.slice(0, limit).map((row) => ({
      ...row,
      percentage: totalUnitsSold > 0 ? Math.round((row.units_sold * 1000) / totalUnitsSold) / 10 : 0,
    }));

    return res.json({
      upgrade_required: false,
      total_units_sold: totalUnitsSold,
      top_selling_product: byUnits[0] || null,
      top_revenue_product: byRevenue[0] || null,
      products,
    });
  } catch (err) {
    return next(err);
  }
});

router.get('/top-services', async (req, res, next) => {
  try {
    const { from, to } = dateRange(req.query);
    const rows = await excludeCancelled(
      db('invoice_items as ii')
      .join('invoices as i', 'i.id', 'ii.invoice_id')
      .where('i.user_id', req.user.id)
      .andWhere('i.created_at', '>=', from)
      .andWhere('i.created_at', '<=', to),
      'i'
    )
      .select('ii.description')
      .sum({ total_kes: 'ii.total_kes' })
      .count({ count: '*' })
      .groupBy('ii.description')
      .orderBy('count', 'desc')
      .limit(10);

    return res.json({
      services: rows.map((row) => ({
        description: row.description,
        count: Number(row.count),
        total_kes: Number(row.total_kes),
      })),
    });
  } catch (err) {
    return next(err);
  }
});

router.get('/customer-retention', async (req, res, next) => {
  try {
    const { from, to } = dateRange(req.query);

    const [customers, revenue] = await Promise.all([
      db('customers')
        .where({ user_id: req.user.id })
        .select(
          db.raw('COUNT(*) as total'),
          db.raw('COUNT(*) FILTER (WHERE visit_count > 1) as repeat_customers'),
          db.raw('COUNT(*) FILTER (WHERE visit_count <= 1) as new_customers')
        )
        .first(),
      excludeCancelled(
        db('invoices as i')
        .join('customers as c', 'c.id', 'i.customer_id')
        .where('i.user_id', req.user.id)
        .andWhere('i.created_at', '>=', from)
        .andWhere('i.created_at', '<=', to),
        'i'
      )
        .select(
          db.raw('COALESCE(SUM(i.total_kes), 0) as total_revenue'),
          db.raw('COALESCE(SUM(CASE WHEN c.visit_count > 1 THEN i.total_kes ELSE 0 END), 0) as repeat_revenue')
        )
        .first(),
    ]);

    const totalRevenue = Number(revenue.total_revenue || 0);
    const repeatRevenue = Number(revenue.repeat_revenue || 0);

    return res.json({
      total_customers: Number(customers.total || 0),
      repeat_customers: Number(customers.repeat_customers || 0),
      new_customers: Number(customers.new_customers || 0),
      total_revenue: totalRevenue,
      repeat_revenue: repeatRevenue,
      repeat_customer_rate: totalRevenue > 0 ? Math.round((repeatRevenue / totalRevenue) * 100) : 0,
    });
  } catch (err) {
    return next(err);
  }
});

router.get('/payment-methods', async (req, res, next) => {
  try {
    const { from, to } = dateRange(req.query);
    const [invoiceRows, quickRows] = await Promise.all([
      excludeCancelled(db('invoices').where({ user_id: req.user.id }))
        .andWhere('created_at', '>=', from)
        .andWhere('created_at', '<=', to)
        .whereNotNull('payment_method')
        .select('payment_method')
        .sum({ total_kes: 'total_kes' })
        .count({ count: '*' })
        .groupBy('payment_method'),
      db('quick_sales')
        .where({ user_id: req.user.id })
        .whereNull('reversed_at')
        .andWhere('created_at', '>=', from)
        .andWhere('created_at', '<=', to)
        .select('payment_method')
        .sum({ total_kes: 'total_kes' })
        .count({ count: '*' })
        .groupBy('payment_method'),
    ]);

    const combined = new Map();
    for (const row of [...invoiceRows, ...quickRows]) {
      const key = String(row.payment_method || '');
      const current = combined.get(key) || { payment_method: key, count: 0, total_kes: 0 };
      current.count += Number(row.count || 0);
      current.total_kes += Number(row.total_kes || 0);
      combined.set(key, current);
    }

    return res.json({
      methods: [...combined.values()],
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;

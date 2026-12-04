// Store orders placed or edited by an admin from the dashboard.
// Prices, shipping and stock follow the same rules as an order placed from the app (utils/storeOrders).
import { Response } from 'express';
import { pool } from '../config/db';
import { AuthRequest } from '../middlewares/security.middleware';
import { generate16CharId } from '../utils/formatId';
import { logAudit } from '../utils/auditLogger';
import { createAndSendNotification } from '../utils/notificationHelper';
import { applyVariantStockChange } from '../utils/productStock';
import {
  calculateShippingFee,
  generateOrderNumber,
  resolveItemPrice,
  stockErrorMessage,
  validateCustomer,
  validateOrderItems,
  variantText,
} from '../utils/storeOrders';

// Only orders nobody has shipped yet can still change
const EDITABLE_STATUSES = ['pending', 'processing'];

class OrderInputError extends Error {}

interface OrderLine {
  product_id: string;
  product_name: string;
  price: number;
  quantity: number;
  size: string | null;
  color: string | null;
  total_price: number;
}

const lineKey = (productId: unknown, color: string | null, size: string | null) =>
  `${String(productId)}|${color ?? ''}|${size ?? ''}`;

const actorEmail = (req: AuthRequest) => req.user?.email || 'admin@sdra.com';

/**
 * Prices the requested items and moves stock by the difference from the order's previous lines.
 * A line kept from the previous version keeps the price the customer was given, even if the
 * product price changed since; a new line takes today's price and must be an active product.
 */
const buildLinesAndMoveStock = async (client: any, items: any[], previousLines: any[] = []): Promise<OrderLine[]> => {
  const unusedPrevious = [...previousLines];
  const lines: OrderLine[] = [];

  for (const item of items) {
    const color = variantText(item.color);
    const size = variantText(item.size);
    const qty = item.quantity === undefined ? 1 : Number(item.quantity);
    const key = lineKey(item.product_id, color, size);

    const prevIdx = unusedPrevious.findIndex((l) => l.product_id && lineKey(l.product_id, l.color, l.size) === key);
    if (prevIdx !== -1) {
      const prev = unusedPrevious.splice(prevIdx, 1)[0];
      const price = Number(prev.price);
      lines.push({ product_id: prev.product_id, product_name: prev.product_name, price, quantity: qty, size, color, total_price: price * qty });
      continue;
    }

    const prodRes = await client.query('SELECT * FROM store_products WHERE id = $1 AND is_active = TRUE', [String(item.product_id)]);
    if (prodRes.rows.length === 0) throw new OrderInputError(`المنتج رقم ${item.product_id} غير متوفر`);
    const prod = prodRes.rows[0];
    const price = resolveItemPrice(prod, color);
    lines.push({ product_id: prod.id, product_name: prod.name, price, quantity: qty, size, color, total_price: price * qty });
  }

  // Net quantity change per product variant: positive takes from stock, negative gives back
  const deltas = new Map<string, { product_id: string; name: string; color: string | null; size: string | null; delta: number }>();
  const addDelta = (productId: string, name: string, color: string | null, size: string | null, delta: number) => {
    const key = lineKey(productId, color, size);
    const entry = deltas.get(key) || { product_id: productId, name, color, size, delta: 0 };
    entry.delta += delta;
    deltas.set(key, entry);
  };
  for (const l of lines) addDelta(l.product_id, l.product_name, l.color, l.size, l.quantity);
  for (const l of previousLines) {
    if (l.product_id) addDelta(l.product_id, l.product_name, l.color, l.size, -(Number(l.quantity) || 0));
  }

  // Give back first, so moving a quantity between lines of the same product never fails on stock
  const ordered = [...deltas.values()].filter((d) => d.delta !== 0).sort((a, b) => a.delta - b.delta);
  for (const d of ordered) {
    const stockRes = await applyVariantStockChange(client, d.product_id, d.color, d.size, -d.delta);
    // A color or size the admin has since removed has nowhere to go back to, like a cancelled order
    if (d.delta < 0) continue;
    if (!stockRes || !stockRes.ok) throw new OrderInputError(stockErrorMessage(d.name, d.color, d.size, stockRes));
  }

  return lines;
};

const insertLines = async (client: any, orderId: string, lines: OrderLine[]) => {
  for (const item of lines) {
    await client.query(
      `INSERT INTO store_order_items (id, order_id, product_id, product_name, price, quantity, size, color, total_price)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [generate16CharId(), orderId, item.product_id, item.product_name, item.price, item.quantity, item.size, item.color, item.total_price]
    );
  }
};

const loadOrderWithItems = async (client: any, id: string) => {
  const res = await client.query(
    `SELECT o.*, (SELECT JSON_AGG(i.*) FROM store_order_items i WHERE i.order_id = o.id) as items
     FROM store_orders o WHERE o.id = $1`,
    [id]
  );
  return res.rows[0];
};

/** Customers to place an order for: name, phone or email */
export const adminSearchStoreCustomers = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const search = String(req.query.search || '').trim().slice(0, 100);
    if (search.length < 2) {
      res.json({ success: true, data: [] });
      return;
    }
    const result = await pool.query(
      `SELECT id, public_id, name, email, phone, address, city
       FROM users
       WHERE name ILIKE $1 OR email ILIKE $1 OR phone ILIKE $1 OR public_id ILIKE $1 OR id = $2
       ORDER BY name ASC
       LIMIT 20`,
      [`%${search}%`, search]
    );
    res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error('Error searching store customers:', error);
    res.status(500).json({ error: 'فشل البحث عن العملاء' });
  }
};

/** An order an admin places for a customer, as the customer would from the app */
export const adminCreateStoreOrder = async (req: AuthRequest, res: Response): Promise<void> => {
  const { user_id, customer_name, customer_phone, customer_address, governorate_id, notes, items } = req.body || {};
  const invalid = validateOrderItems(items) || validateCustomer(req.body);
  if (invalid) {
    res.status(400).json({ error: invalid });
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    let userId: string | null = null;
    if (user_id) {
      const userRes = await client.query('SELECT id FROM users WHERE id = $1', [String(user_id)]);
      if (userRes.rows.length === 0) throw new OrderInputError('العميل المختار غير موجود');
      userId = userRes.rows[0].id;
    }

    const lines = await buildLinesAndMoveStock(client, items);
    const subtotal = lines.reduce((sum, l) => sum + l.total_price, 0);
    const shippingFee = await calculateShippingFee(client, governorate_id);
    const orderNumber = generateOrderNumber();

    const orderRes = await client.query(
      `INSERT INTO store_orders
       (id, order_number, user_id, customer_name, customer_phone, customer_address, governorate_id, subtotal, shipping_fee, total, status, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', $11)
       RETURNING id`,
      [
        generate16CharId(), orderNumber, userId,
        customer_name.trim(), customer_phone.trim(), customer_address.trim(),
        governorate_id || null, subtotal, shippingFee, subtotal + shippingFee, notes ? String(notes).trim() || null : null,
      ]
    );
    const orderId = orderRes.rows[0].id;
    await insertLines(client, orderId, lines);
    const order = await loadOrderWithItems(client, orderId);
    await client.query('COMMIT');

    await logAudit(
      actorEmail(req),
      'إنشاء طلب متجر',
      `إنشاء الطلب #${orderNumber} للعميل ${order.customer_name} بإجمالي ${order.total}`,
      req.ip,
      req.user?.email || 'المسؤول',
      null,
      JSON.stringify({ orderId, orderNumber, total: order.total, items: lines })
    );

    if (userId) {
      await createAndSendNotification({
        userId,
        title: 'طلب متجر جديد',
        subtitle: `تم تسجيل طلب لك برقم #${orderNumber}`,
        category: 'store',
        icon: 'bag-outline',
        iconBg: '#ECFDF5',
        iconColor: '#059669',
        data: { type: 'order_created', orderNumber, orderId },
      });
    }

    res.status(201).json({ success: true, message: 'تم إنشاء الطلب بنجاح', data: order });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error instanceof OrderInputError) {
      res.status(400).json({ error: error.message });
      return;
    }
    console.error('Error creating store order by admin:', error);
    res.status(500).json({ error: 'فشل إنشاء الطلب' });
  } finally {
    client.release();
  }
};

/** Customer details and lines of an order that has not shipped yet */
export const adminUpdateStoreOrder = async (req: AuthRequest, res: Response): Promise<void> => {
  const id = String(req.params.id);
  const { customer_name, customer_phone, customer_address, governorate_id, notes, items } = req.body || {};
  const invalid = validateOrderItems(items) || validateCustomer(req.body);
  if (invalid) {
    res.status(400).json({ error: invalid });
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Locked so a status change or another edit cannot interleave with this one
    const before = await client.query('SELECT * FROM store_orders WHERE id = $1 FOR UPDATE', [id]);
    const current = before.rows[0];
    if (!current) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'الطلب غير موجود' });
      return;
    }
    if (!EDITABLE_STATUSES.includes(current.status || 'pending')) {
      await client.query('ROLLBACK');
      res.status(409).json({ error: 'لا يمكن تعديل الطلب بعد شحنه أو إلغائه' });
      return;
    }

    const previousLinesRes = await client.query('SELECT * FROM store_order_items WHERE order_id = $1', [id]);
    const previousLines = previousLinesRes.rows;
    const lines = await buildLinesAndMoveStock(client, items, previousLines);
    const subtotal = lines.reduce((sum, l) => sum + l.total_price, 0);

    // The fee charged at checkout stays unless the destination changes
    const nextGovernorate = governorate_id || null;
    const shippingFee = String(nextGovernorate ?? '') === String(current.governorate_id ?? '')
      ? Number(current.shipping_fee) || 0
      : await calculateShippingFee(client, nextGovernorate);

    await client.query('DELETE FROM store_order_items WHERE order_id = $1', [id]);
    await insertLines(client, id, lines);
    await client.query(
      `UPDATE store_orders
       SET customer_name = $1, customer_phone = $2, customer_address = $3, governorate_id = $4,
           notes = $5, subtotal = $6, shipping_fee = $7, total = $8, updated_at = NOW()
       WHERE id = $9`,
      [
        customer_name.trim(), customer_phone.trim(), customer_address.trim(), nextGovernorate,
        notes ? String(notes).trim() || null : null, subtotal, shippingFee, subtotal + shippingFee, id,
      ]
    );
    const order = await loadOrderWithItems(client, id);
    await client.query('COMMIT');

    await logAudit(
      actorEmail(req),
      'تعديل طلب متجر',
      `تعديل الطلب #${order.order_number}`,
      req.ip,
      req.user?.email || 'المسؤول',
      JSON.stringify({ ...current, items: previousLines }),
      JSON.stringify({ orderId: order.id, orderNumber: order.order_number, ...order })
    );

    if (order.user_id) {
      await createAndSendNotification({
        userId: order.user_id,
        title: 'تم تعديل طلبك',
        subtitle: `تم تعديل طلبك رقم #${order.order_number}، الإجمالي الآن ${order.total}`,
        category: 'store',
        icon: 'bag-handle-outline',
        iconBg: '#EFF6FF',
        iconColor: '#2563EB',
        data: { type: 'order_updated', orderNumber: order.order_number, orderId: order.id },
      });
    }

    res.json({ success: true, message: 'تم تعديل الطلب بنجاح', data: order });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error instanceof OrderInputError) {
      res.status(400).json({ error: error.message });
      return;
    }
    console.error('Error updating store order by admin:', error);
    res.status(500).json({ error: 'فشل تعديل الطلب' });
  } finally {
    client.release();
  }
};

// Store orders placed or edited by an admin from the dashboard.
// Prices, shipping and stock follow the same rules as an order placed from the app (utils/storeOrders).
import { Response } from 'express';
import { pool } from '../config/db';
import { AuthRequest } from '../middlewares/security.middleware';
import { generate16CharId } from '../utils/formatId';
import { logAudit } from '../utils/auditLogger';
import { createAndSendNotification } from '../utils/notificationHelper';
import { applyVariantStockChange } from '../utils/productStock';
import { ORDER_RETURNS_SQL } from '../utils/storeReturns';
import { emailInvoiceInBackground } from '../utils/storeInvoice';
import {
  calculateShippingFee,
  generateOrderNumber,
  resolveItemPrice,
  stockErrorMessage,
  validateCustomer,
  validateOrderItems,
  variantText,
} from '../utils/storeOrders';
import {
  computeCouponDiscount,
  CouponRejectedError,
  findCouponByCode,
  redeemCoupon,
  releaseCoupon,
} from './coupons.controller';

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

interface OrderCoupon {
  couponId: string | null;
  couponCode: string | null;
  discount: number;
}

const NO_COUPON: OrderCoupon = { couponId: null, couponCode: null, discount: 0 };

const couponError = (error: unknown): never => {
  if (error instanceof CouponRejectedError) throw new OrderInputError(error.message);
  throw error;
};

// A code the order does not hold yet: checked like the app checks it, then one use is counted
const takeNewCoupon = async (client: any, code: string, subtotal: number, lines: OrderLine[]): Promise<OrderCoupon> => {
  const coupon = await findCouponByCode(client, code);
  if (!coupon) throw new OrderInputError('كوبون الخصم غير صالح أو منتهي الصلاحية');
  let discount = 0;
  try {
    discount = computeCouponDiscount(coupon, { type: 'product', amount: subtotal, targetIds: lines.map((l) => l.product_id) });
  } catch (error) {
    couponError(error);
  }
  // Counted in the same transaction, so two orders cannot both take a coupon's last use
  if (!(await redeemCoupon(client, coupon.id))) throw new OrderInputError('عذراً، لقد استنفد هذا الكوبون الحد الأقصى للاستخدام');
  return { couponId: coupon.id, couponCode: coupon.code, discount };
};

/**
 * The coupon of an edited order. The coupon it already holds stays without counting another use, even if it has
 * since expired or run out, and its discount follows the new subtotal; a different code is checked as new and the
 * old one gets its use back. requestedCode undefined keeps the order's coupon, empty removes it.
 */
const resolveEditedCoupon = async (
  client: any,
  current: any,
  requestedCode: unknown,
  subtotal: number,
  lines: OrderLine[]
): Promise<OrderCoupon> => {
  const held = current.coupon_id ? String(current.coupon_code || '') : '';
  const wanted = requestedCode === undefined ? held : String(requestedCode ?? '').trim().toUpperCase();

  if (held && wanted === held.toUpperCase()) {
    const couponRes = await client.query('SELECT * FROM coupons WHERE id = $1', [current.coupon_id]);
    const coupon = couponRes.rows[0];
    // A coupon deleted since keeps the amount it gave, never more than the new subtotal
    if (!coupon) return { couponId: current.coupon_id, couponCode: held, discount: Math.min(Number(current.discount_amount) || 0, subtotal) };
    try {
      const discount = computeCouponDiscount(coupon, { type: 'product', amount: subtotal, targetIds: lines.map((l) => l.product_id), keepAvailability: true });
      return { couponId: coupon.id, couponCode: held, discount };
    } catch (error) {
      return couponError(error);
    }
  }

  if (current.coupon_id) await releaseCoupon(client, current.coupon_id);
  return wanted ? takeNewCoupon(client, wanted, subtotal, lines) : NO_COUPON;
};

/** A fixed discount amount typed by the admin; null when none was given */
const readManualDiscount = (value: unknown, subtotal: number): number | null => {
  if (value === undefined || value === null || value === '') return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) throw new OrderInputError('قيمة الخصم غير صالحة');
  if (amount === 0) return null;
  if (amount > subtotal) throw new OrderInputError('قيمة الخصم أكبر من قيمة المنتجات');
  return Math.round(amount * 100) / 100;
};

// A discount is either a coupon code or a fixed amount, never both
const checkSingleDiscount = (couponCode: unknown, manualDiscount: unknown) => {
  const hasCode = couponCode !== undefined && couponCode !== null && String(couponCode).trim() !== '';
  const hasAmount = manualDiscount !== undefined && manualDiscount !== null && manualDiscount !== '' && Number(manualDiscount) !== 0;
  if (hasCode && hasAmount) throw new OrderInputError('اختر إما كود خصم أو مبلغ خصم ثابت، وليس الاثنين معاً');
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
    `SELECT o.*, (SELECT JSON_AGG(i.*) FROM store_order_items i WHERE i.order_id = o.id) as items,
            ${ORDER_RETURNS_SQL('o')} as returns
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
  const { user_id, customer_name, customer_phone, customer_address, governorate_id, notes, items, coupon_code, manual_discount } = req.body || {};
  const invalid = validateOrderItems(items) || validateCustomer(req.body);
  if (invalid) {
    res.status(400).json({ error: invalid });
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    checkSingleDiscount(coupon_code, manual_discount);

    let userId: string | null = null;
    if (user_id) {
      const userRes = await client.query('SELECT id FROM users WHERE id = $1', [String(user_id)]);
      if (userRes.rows.length === 0) throw new OrderInputError('العميل المختار غير موجود');
      userId = userRes.rows[0].id;
    }

    const lines = await buildLinesAndMoveStock(client, items);
    const subtotal = lines.reduce((sum, l) => sum + l.total_price, 0);
    const shippingFee = await calculateShippingFee(client, governorate_id);
    const couponCode = coupon_code ? String(coupon_code).trim() : '';
    const manual = readManualDiscount(manual_discount, subtotal);
    const coupon = couponCode
      ? await takeNewCoupon(client, couponCode, subtotal, lines)
      : manual !== null ? { ...NO_COUPON, discount: manual } : NO_COUPON;
    const orderNumber = generateOrderNumber();

    const orderRes = await client.query(
      `INSERT INTO store_orders
       (id, order_number, user_id, customer_name, customer_phone, customer_address, governorate_id, subtotal, shipping_fee, total, status, notes,
        coupon_id, coupon_code, discount_amount)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', $11, $12, $13, $14)
       RETURNING id`,
      [
        generate16CharId(), orderNumber, userId,
        customer_name.trim(), customer_phone.trim(), customer_address.trim(),
        governorate_id || null, subtotal, shippingFee, subtotal - coupon.discount + shippingFee, notes ? String(notes).trim() || null : null,
        coupon.couponId, coupon.couponCode, coupon.discount,
      ]
    );
    const orderId = orderRes.rows[0].id;
    await insertLines(client, orderId, lines);
    const order = await loadOrderWithItems(client, orderId);
    await client.query('COMMIT');

    await logAudit(
      actorEmail(req),
      'إنشاء طلب متجر',
      `إنشاء الطلب #${orderNumber} للعميل ${order.customer_name} بإجمالي ${order.total}${coupon.couponCode ? ` (كوبون ${coupon.couponCode} بخصم ${coupon.discount})` : coupon.discount > 0 ? ` (خصم ثابت ${coupon.discount})` : ''}`,
      req.ip,
      req.user?.email || 'المسؤول',
      null,
      JSON.stringify({ orderId, orderNumber, total: order.total, coupon_code: coupon.couponCode, discount_amount: coupon.discount, items: lines })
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

    emailInvoiceInBackground(orderId);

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
  const { customer_name, customer_phone, customer_address, governorate_id, notes, items, coupon_code, manual_discount } = req.body || {};
  const invalid = validateOrderItems(items) || validateCustomer(req.body);
  if (invalid) {
    res.status(400).json({ error: invalid });
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    checkSingleDiscount(coupon_code, manual_discount);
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
    // A fixed amount replaces any coupon (which gets its use back); left out, an order that had a fixed
    // amount keeps it, never more than the new subtotal
    const keepsManual = manual_discount === undefined && coupon_code === undefined && !current.coupon_id && Number(current.discount_amount) > 0;
    const manual = keepsManual
      ? Math.min(Number(current.discount_amount), subtotal)
      : readManualDiscount(manual_discount, subtotal);
    let coupon: OrderCoupon;
    if (manual !== null) {
      if (current.coupon_id) await releaseCoupon(client, current.coupon_id);
      coupon = { ...NO_COUPON, discount: manual };
    } else {
      coupon = await resolveEditedCoupon(client, current, coupon_code, subtotal, lines);
    }

    await client.query('DELETE FROM store_order_items WHERE order_id = $1', [id]);
    await insertLines(client, id, lines);
    await client.query(
      `UPDATE store_orders
       SET customer_name = $1, customer_phone = $2, customer_address = $3, governorate_id = $4,
           notes = $5, subtotal = $6, shipping_fee = $7, total = $8,
           coupon_id = $9, coupon_code = $10, discount_amount = $11, updated_at = NOW()
       WHERE id = $12`,
      [
        customer_name.trim(), customer_phone.trim(), customer_address.trim(), nextGovernorate,
        notes ? String(notes).trim() || null : null, subtotal, shippingFee, subtotal - coupon.discount + shippingFee,
        coupon.couponId, coupon.couponCode, coupon.discount, id,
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

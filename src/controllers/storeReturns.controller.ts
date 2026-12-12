// Returns of store orders, registered by an admin once the order has left for shipping.
// Each return lists the order lines and quantities sent back; the admin decides whether those
// quantities go back into stock (resellable) or not (damaged, lost…).
import crypto from 'crypto';
import { Response } from 'express';
import { pool } from '../config/db';
import { AuthRequest } from '../middlewares/security.middleware';
import { generate16CharId } from '../utils/formatId';
import { logAudit } from '../utils/auditLogger';
import { applyVariantStockChange } from '../utils/productStock';
import { stockErrorMessage } from '../utils/storeOrders';
import { ORDER_RETURNS_SQL } from '../utils/storeReturns';

// A return is only possible once the order has been handed to shipping
export const RETURNABLE_STATUSES = ['shipped', 'delivered'];

const MAX_REASON_LENGTH = 1000;

class ReturnInputError extends Error {}

const generateReturnNumber = () => `RET-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

/** Registers a return on an order; body: { items: [{ order_item_id, quantity }], restock, reason } */
export const adminCreateStoreReturn = async (req: AuthRequest, res: Response): Promise<void> => {
  const orderId = String(req.params.id);
  const { items, restock, reason } = req.body || {};

  if (!Array.isArray(items) || items.length === 0) {
    res.status(400).json({ error: 'اختر منتجاً واحداً على الأقل لإرجاعه' });
    return;
  }
  const reasonText = reason === undefined || reason === null ? '' : String(reason).trim();
  if (reasonText.length > MAX_REASON_LENGTH) {
    res.status(400).json({ error: 'سبب الإرجاع طويل جداً' });
    return;
  }

  // Merges repeated lines and rejects anything that is not a whole positive quantity
  const requested = new Map<string, number>();
  for (const item of items) {
    const qty = Number(item?.quantity);
    const lineId = item?.order_item_id === undefined || item?.order_item_id === null ? '' : String(item.order_item_id);
    if (!lineId || !Number.isInteger(qty) || qty < 1) {
      res.status(400).json({ error: 'كمية المرتجع غير صالحة' });
      return;
    }
    requested.set(lineId, (requested.get(lineId) || 0) + qty);
  }

  const shouldRestock = restock === true || restock === 'true';
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Locked so two admins cannot return the same quantity twice
    const orderRes = await client.query('SELECT * FROM store_orders WHERE id = $1 FOR UPDATE', [orderId]);
    const order = orderRes.rows[0];
    if (!order) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'الطلب غير موجود' });
      return;
    }
    if (!RETURNABLE_STATUSES.includes(order.status)) {
      await client.query('ROLLBACK');
      res.status(409).json({ error: 'لا يمكن تسجيل مرتجع إلا بعد شحن الطلب' });
      return;
    }

    const linesRes = await client.query(
      `SELECT i.*,
              COALESCE((SELECT SUM(ri.quantity) FROM store_return_items ri WHERE ri.order_item_id = i.id), 0)::int AS returned_quantity
       FROM store_order_items i WHERE i.order_id = $1`,
      [orderId]
    );
    const linesById = new Map<string, any>(linesRes.rows.map((l: any) => [String(l.id), l]));

    const returnLines: any[] = [];
    for (const [lineId, qty] of requested) {
      const line = linesById.get(lineId);
      if (!line) throw new ReturnInputError('أحد المنتجات المختارة ليس ضمن هذا الطلب');
      const remaining = (Number(line.quantity) || 0) - (Number(line.returned_quantity) || 0);
      if (qty > remaining) {
        throw new ReturnInputError(
          remaining > 0
            ? `أقصى كمية يمكن إرجاعها من "${line.product_name}" هي ${remaining}`
            : `تم إرجاع كل كمية "${line.product_name}" من قبل`
        );
      }
      const price = Number(line.price) || 0;
      returnLines.push({ line, qty, price, total: Math.round(price * qty * 100) / 100 });
    }

    if (shouldRestock) {
      for (const { line, qty } of returnLines) {
        // A product deleted since, or a color/size removed from it, has nowhere to go back to
        const stockRes = line.product_id
          ? await applyVariantStockChange(client, line.product_id, line.color, line.size, qty)
          : null;
        if (!stockRes || !stockRes.ok) {
          const why = stockRes ? stockErrorMessage(line.product_name, line.color, line.size, stockRes) : `المنتج "${line.product_name}" لم يعد موجوداً في المتجر`;
          throw new ReturnInputError(`${why}؛ لا يمكن إعادته للمخزون. سجّل المرتجع بدون إضافة للمخزون`);
        }
      }
    }

    const totalAmount = returnLines.reduce((sum, l) => sum + l.total, 0);
    const returnId = generate16CharId();
    const returnNumber = generateReturnNumber();
    const createdBy = req.user?.email || 'المسؤول';
    await client.query(
      `INSERT INTO store_returns (id, return_number, order_id, order_number, customer_name, restocked, reason, total_amount, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [returnId, returnNumber, order.id, order.order_number, order.customer_name, shouldRestock, reasonText || null, totalAmount, createdBy]
    );
    for (const { line, qty, price, total } of returnLines) {
      await client.query(
        `INSERT INTO store_return_items (id, return_id, order_item_id, product_id, product_name, size, color, price, quantity, total_price)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [generate16CharId(), returnId, line.id, line.product_id, line.product_name, line.size, line.color, price, qty, total]
      );
    }

    const fullRes = await client.query(
      `SELECT o.*,
              (SELECT JSON_AGG(i.*) FROM store_order_items i WHERE i.order_id = o.id) as items,
              ${ORDER_RETURNS_SQL('o')} as returns
       FROM store_orders o WHERE o.id = $1`,
      [orderId]
    );
    await client.query('COMMIT');
    const updatedOrder = fullRes.rows[0];

    const summary = returnLines.map((l) => `${l.line.product_name} × ${l.qty}`).join('، ');
    await logAudit(
      createdBy,
      'تسجيل مرتجع طلب متجر',
      `تسجيل المرتجع ${returnNumber} على الطلب #${order.order_number} (${summary})${shouldRestock ? ' مع الإضافة للمخزون' : ' بدون إضافة للمخزون'}`,
      req.ip,
      createdBy,
      null,
      JSON.stringify({ orderId: order.id, orderNumber: order.order_number, returnNumber, restocked: shouldRestock, reason: reasonText || null, totalAmount, items: returnLines.map((l) => ({ order_item_id: l.line.id, product_name: l.line.product_name, quantity: l.qty })) })
    );

    // Returns are internal to the admin panel: the customer gets no notification and never sees them

    res.status(201).json({ success: true, message: 'تم تسجيل المرتجع بنجاح', data: updatedOrder });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error instanceof ReturnInputError) {
      res.status(400).json({ error: error.message });
      return;
    }
    console.error('Error creating store return:', error);
    res.status(500).json({ error: 'فشل تسجيل المرتجع' });
  } finally {
    client.release();
  }
};

/** Every return, newest first, with its lines */
export const adminGetStoreReturns = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await pool.query(
      `SELECT r.*,
              (SELECT JSON_AGG(ri.* ORDER BY ri.product_name) FROM store_return_items ri WHERE ri.return_id = r.id) as items
       FROM store_returns r
       ORDER BY r.created_at DESC`
    );
    res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error('Error fetching store returns:', error);
    res.status(500).json({ error: 'فشل جلب المرتجعات' });
  }
};

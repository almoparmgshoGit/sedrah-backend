import { Response } from 'express';
import { pool } from '../config/db';
import { AuthRequest } from '../middlewares/security.middleware';
import { logAudit } from '../utils/auditLogger';
import { resolveAdminAlerts } from '../utils/adminAlerts';

/*
 * Permanent deletes from the admin panel (single row; the panel's bulk actions call them per row).
 * Each one refuses what would silently destroy other records through the database cascades:
 * the reason is returned so the panel can show why a row was skipped.
 */

const actor = (req: AuthRequest) => req.user?.email || 'المسؤول';

const audit = (req: AuthRequest, action: string, details: string, before: unknown) =>
  logAudit(actor(req), action, details, req.ip, actor(req), JSON.stringify(before ?? null), null);

const fail = (res: Response, error: unknown, message: string) => {
  console.error(message, error);
  res.status(500).json({ error: message });
};

/** Bookings: cascades to stages, receipt history and the platform earning. A settled commission is kept. */
export const deleteBookingByAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const found = await pool.query(
      `SELECT b.id, b.booking_reference, b.status, b.customer_name, pe.settlement_id
       FROM bookings b LEFT JOIN platform_earnings pe ON pe.booking_id = b.id
       WHERE b.id = $1 OR b.booking_reference = $1`,
      [id]
    );
    const booking = found.rows[0];
    if (!booking) {
      res.status(404).json({ error: 'الحجز غير موجود' });
      return;
    }
    if (booking.settlement_id) {
      res.status(409).json({ error: `عمولة الحجز ${booking.booking_reference || ''} مسوّاة مع الشركة، لا يمكن حذفه` });
      return;
    }
    await pool.query('DELETE FROM bookings WHERE id = $1', [booking.id]);
    await resolveAdminAlerts('booking', String(booking.id), actor(req));
    await audit(req, 'حذف حجز', `تم حذف الحجز ${booking.booking_reference || booking.id} نهائياً`, booking);
    res.json({ success: true, message: 'تم حذف الحجز' });
  } catch (error) {
    fail(res, error, 'فشل حذف الحجز');
  }
};

/** Store orders: only finished ones, so stock reserved by an open order is never lost */
export const deleteStoreOrderByAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const found = await pool.query('SELECT id, order_number, status FROM store_orders WHERE id = $1', [String(req.params.id)]);
    const order = found.rows[0];
    if (!order) {
      res.status(404).json({ error: 'الطلب غير موجود' });
      return;
    }
    if (!['delivered', 'cancelled'].includes(order.status)) {
      res.status(409).json({ error: `الطلب #${order.order_number} ما زال مفتوحاً؛ ألغِه أولاً ليعود المخزون ثم احذفه` });
      return;
    }
    await pool.query('DELETE FROM store_orders WHERE id = $1', [order.id]);
    await resolveAdminAlerts('store_order', String(order.id), actor(req));
    await audit(req, 'حذف طلب متجر', `تم حذف طلب المتجر #${order.order_number} نهائياً`, order);
    res.json({ success: true, message: 'تم حذف الطلب' });
  } catch (error) {
    fail(res, error, 'فشل حذف الطلب');
  }
};

/** Companies: cascades to packages, team, documents… so a company with bookings is refused */
export const deleteCompanyByAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const found = await pool.query(
      `SELECT c.id, c.name,
              (SELECT COUNT(*) FROM bookings b JOIN packages p ON b.package_id = p.id WHERE p.company_id = c.id)::int AS bookings_count
       FROM companies c WHERE c.id = $1 OR c.public_id = $1`,
      [id]
    );
    const company = found.rows[0];
    if (!company) {
      res.status(404).json({ error: 'الشركة غير موجودة' });
      return;
    }
    if (company.bookings_count > 0) {
      res.status(409).json({ error: `على شركة "${company.name}" ${company.bookings_count} حجز، لا يمكن حذفها. استخدم الإيقاف بدلاً من الحذف` });
      return;
    }
    await pool.query('DELETE FROM companies WHERE id = $1', [company.id]);
    await pool.query(
      `UPDATE cities SET total_packages = (SELECT COUNT(*) FROM packages p WHERE p.city_id = cities.id)`
    ).catch(() => {});
    await resolveAdminAlerts('company', String(company.id), actor(req));
    await audit(req, 'حذف شركة', `تم حذف الشركة "${company.name}" نهائياً`, company);
    res.json({ success: true, message: 'تم حذف الشركة' });
  } catch (error) {
    fail(res, error, 'فشل حذف الشركة');
  }
};

/** Cities: the database would delete their companies and packages too, so a city in use is refused */
export const deleteCityByAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const found = await pool.query(
      `SELECT c.id, c.name,
              (SELECT COUNT(*) FROM companies co WHERE co.city_id = c.id)::int AS companies_count,
              (SELECT COUNT(*) FROM packages p WHERE p.city_id = c.id)::int AS packages_count
       FROM cities c WHERE c.id = $1`,
      [String(req.params.id)]
    );
    const city = found.rows[0];
    if (!city) {
      res.status(404).json({ error: 'المدينة غير موجودة' });
      return;
    }
    if (city.companies_count > 0 || city.packages_count > 0) {
      res.status(409).json({ error: `مدينة "${city.name}" مرتبطة بـ ${city.companies_count} شركة و${city.packages_count} باقة، لا يمكن حذفها` });
      return;
    }
    await pool.query('DELETE FROM cities WHERE id = $1', [city.id]);
    await audit(req, 'حذف مدينة', `تم حذف المدينة "${city.name}" نهائياً`, city);
    res.json({ success: true, message: 'تم حذف المدينة' });
  } catch (error) {
    fail(res, error, 'فشل حذف المدينة');
  }
};

/** Company join requests: the company created from an approved request stays */
export const deleteCompanyRequestByAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const found = await pool.query('SELECT id, company_name, status FROM company_requests WHERE id = $1', [String(req.params.id)]);
    const request = found.rows[0];
    if (!request) {
      res.status(404).json({ error: 'الطلب غير موجود' });
      return;
    }
    await pool.query('DELETE FROM company_requests WHERE id = $1', [request.id]);
    await resolveAdminAlerts('company_request', String(request.id), actor(req));
    await audit(req, 'حذف طلب انضمام شركة', `تم حذف طلب انضمام "${request.company_name}" نهائياً`, request);
    res.json({ success: true, message: 'تم حذف الطلب' });
  } catch (error) {
    fail(res, error, 'فشل حذف الطلب');
  }
};

/** Audit log entries: owner (super admin) only, and the delete itself is logged */
export const deleteAuditLogByAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  if (req.user?.role !== 'super_admin') {
    res.status(403).json({ error: 'حذف سجل التدقيق متاح لمالك المنصة (المشرف العام) فقط' });
    return;
  }
  try {
    const found = await pool.query('SELECT id, admin_email, action, created_at FROM audit_logs WHERE id = $1', [String(req.params.id)]);
    const entry = found.rows[0];
    if (!entry) {
      res.status(404).json({ error: 'السجل غير موجود' });
      return;
    }
    await pool.query('DELETE FROM audit_logs WHERE id = $1', [entry.id]);
    await audit(req, 'حذف سجل تدقيق', `تم حذف سجل "${entry.action}" (${entry.admin_email})`, entry);
    res.json({ success: true, message: 'تم حذف السجل' });
  } catch (error) {
    fail(res, error, 'فشل حذف السجل');
  }
};

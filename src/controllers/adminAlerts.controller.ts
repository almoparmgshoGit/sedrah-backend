import { Response } from 'express';
import { pool } from '../config/db';
import { AuthRequest } from '../middlewares/security.middleware';
import { canAccessModule, getGrantedPermissions } from '../middlewares/permission.middleware';
import { ALERT_MODULES } from '../utils/adminAlerts';
import { generate16CharId } from '../utils/formatId';
import { logAudit } from '../utils/auditLogger';

// The alert modules this admin may see
const visibleModules = async (req: AuthRequest): Promise<string[]> => {
  const granted = await getGrantedPermissions(String(req.user!.id), req.user!.role);
  return ALERT_MODULES.filter((m) => canAccessModule(granted, m));
};

// Unread alerts that someone already handled no longer ask for attention
const UNREAD = `r.alert_id IS NULL AND a.resolved_at IS NULL`;

const STATUS_FILTERS: Record<string, string> = {
  all: 'TRUE',
  unread: UNREAD,
  open: `a.requires_action AND a.resolved_at IS NULL`,
  resolved: `a.resolved_at IS NOT NULL`,
};

export const listAdminAlerts = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const modules = await visibleModules(req);
    const requested = typeof req.query.module === 'string' && req.query.module ? [req.query.module] : modules;
    const allowed = requested.filter((m) => modules.includes(m));
    const status = STATUS_FILTERS[String(req.query.status || 'all')] ? String(req.query.status || 'all') : 'all';
    const limit = Math.min(Math.max(parseInt(String(req.query.limit || '30'), 10) || 30, 1), 100);
    const before = typeof req.query.before === 'string' && !Number.isNaN(Date.parse(req.query.before)) ? req.query.before : null;

    if (allowed.length === 0) {
      res.json({ success: true, data: [], hasMore: false });
      return;
    }

    const result = await pool.query(
      `SELECT a.*, (r.alert_id IS NOT NULL) AS is_read
       FROM admin_alerts a
       LEFT JOIN admin_alert_reads r ON r.alert_id = a.id AND r.admin_id = $1
       WHERE a.module = ANY($2) AND ${STATUS_FILTERS[status]}
         AND ($3::timestamp IS NULL OR a.updated_at < $3::timestamp)
       ORDER BY a.updated_at DESC
       LIMIT $4`,
      [String(req.user!.id), allowed, before, limit + 1]
    );
    res.json({ success: true, data: result.rows.slice(0, limit), hasMore: result.rows.length > limit });
  } catch (error) {
    console.error('List admin alerts error:', error);
    res.status(500).json({ error: 'تعذر جلب التنبيهات' });
  }
};

export const getAdminAlertsSummary = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const modules = await visibleModules(req);
    const byModule: Record<string, { unread: number; open: number }> = {};
    for (const m of modules) byModule[m] = { unread: 0, open: 0 };

    if (modules.length > 0) {
      const result = await pool.query(
        `SELECT a.module,
                COUNT(*) FILTER (WHERE ${UNREAD})::int AS unread,
                COUNT(*) FILTER (WHERE a.requires_action AND a.resolved_at IS NULL)::int AS open
         FROM admin_alerts a
         LEFT JOIN admin_alert_reads r ON r.alert_id = a.id AND r.admin_id = $1
         WHERE a.module = ANY($2) AND (a.resolved_at IS NULL)
         GROUP BY a.module`,
        [String(req.user!.id), modules]
      );
      for (const row of result.rows) byModule[row.module] = { unread: row.unread, open: row.open };
    }

    const totals = Object.values(byModule).reduce((t, m) => ({ unread: t.unread + m.unread, open: t.open + m.open }), { unread: 0, open: 0 });
    res.json({ success: true, data: { ...totals, modules, byModule } });
  } catch (error) {
    console.error('Admin alerts summary error:', error);
    res.status(500).json({ error: 'تعذر جلب ملخص التنبيهات' });
  }
};

export const markAdminAlertRead = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const modules = await visibleModules(req);
    const alert = await pool.query('SELECT id FROM admin_alerts WHERE id = $1 AND module = ANY($2)', [String(req.params.id), modules]);
    if (alert.rows.length === 0) {
      res.status(404).json({ error: 'التنبيه غير موجود' });
      return;
    }
    await pool.query(
      `INSERT INTO admin_alert_reads (alert_id, admin_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [alert.rows[0].id, String(req.user!.id)]
    );
    res.json({ success: true });
  } catch (error) {
    console.error('Mark admin alert read error:', error);
    res.status(500).json({ error: 'تعذر تحديث التنبيه' });
  }
};

export const markAllAdminAlertsRead = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const modules = await visibleModules(req);
    const requested = typeof req.body?.module === 'string' && req.body.module ? [req.body.module] : modules;
    const allowed = requested.filter((m: string) => modules.includes(m));
    if (allowed.length > 0) {
      await pool.query(
        `INSERT INTO admin_alert_reads (alert_id, admin_id)
         SELECT a.id, $1::varchar FROM admin_alerts a
         WHERE a.module = ANY($2)
           AND NOT EXISTS (SELECT 1 FROM admin_alert_reads r WHERE r.alert_id = a.id AND r.admin_id = $1::varchar)
         ON CONFLICT DO NOTHING`,
        [String(req.user!.id), allowed]
      );
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Mark all admin alerts read error:', error);
    res.status(500).json({ error: 'تعذر تحديث التنبيهات' });
  }
};

/* ───────────── Email preferences of the platform alerts ───────────── */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Only modules from the known list survive, in a stable order
const cleanModules = (value: unknown, allowed: string[]): string[] =>
  Array.isArray(value) ? allowed.filter((m) => value.includes(m)) : [];

/** The signed-in admin's alert email choices, limited to the modules they can see */
export const getMyAlertPrefs = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const modules = await visibleModules(req);
    const [pref, me] = await Promise.all([
      pool.query('SELECT email_enabled, email_modules FROM admin_alert_prefs WHERE admin_id = $1', [String(req.user!.id)]),
      pool.query('SELECT email FROM users WHERE id = $1', [String(req.user!.id)]),
    ]);
    const row = pref.rows[0];
    res.json({
      success: true,
      data: {
        email: me.rows[0]?.email || null,
        available_modules: modules,
        email_enabled: row ? row.email_enabled : true,
        // No saved choice = every module the admin can see
        email_modules: row && Array.isArray(row.email_modules) ? row.email_modules.filter((m: string) => modules.includes(m)) : modules,
      },
    });
  } catch (error) {
    console.error('Get alert prefs error:', error);
    res.status(500).json({ error: 'تعذر جلب تفضيلات التنبيهات' });
  }
};

export const updateMyAlertPrefs = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const modules = await visibleModules(req);
    const emailEnabled = req.body?.email_enabled !== false;
    const chosen = cleanModules(req.body?.email_modules, modules);
    await pool.query(
      `INSERT INTO admin_alert_prefs (admin_id, email_enabled, email_modules, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (admin_id) DO UPDATE SET email_enabled = EXCLUDED.email_enabled, email_modules = EXCLUDED.email_modules, updated_at = NOW()`,
      [String(req.user!.id), emailEnabled, chosen]
    );
    res.json({ success: true, data: { email_enabled: emailEnabled, email_modules: chosen } });
  } catch (error) {
    console.error('Update alert prefs error:', error);
    res.status(500).json({ error: 'تعذر حفظ تفضيلات التنبيهات' });
  }
};

const requireOwner = (req: AuthRequest, res: Response): boolean => {
  if (req.user?.role === 'super_admin') return true;
  res.status(403).json({ error: 'هذا الإعداد متاح لمالك المنصة (المشرف العام) فقط' });
  return false;
};

/** Extra addresses that receive the platform alerts by email (owner only) */
export const listAlertRecipients = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!requireOwner(req, res)) return;
  try {
    const result = await pool.query(
      'SELECT id, email, label, modules, enabled, created_by, created_at FROM admin_alert_extra_recipients ORDER BY created_at ASC'
    );
    res.json({ success: true, data: result.rows.map((r: any) => ({ ...r, modules: r.modules || [] })), modules: ALERT_MODULES });
  } catch (error) {
    console.error('List alert recipients error:', error);
    res.status(500).json({ error: 'تعذر جلب عناوين الاستقبال' });
  }
};

const MAX_EXTRA_RECIPIENTS = 20;

/** Replaces the whole list in one save */
export const saveAlertRecipients = async (req: AuthRequest, res: Response): Promise<void> => {
  if (!requireOwner(req, res)) return;
  const list = Array.isArray(req.body?.recipients) ? req.body.recipients : null;
  if (!list) {
    res.status(400).json({ error: 'قائمة العناوين غير صالحة' });
    return;
  }
  if (list.length > MAX_EXTRA_RECIPIENTS) {
    res.status(400).json({ error: `الحد الأقصى ${MAX_EXTRA_RECIPIENTS} عنواناً` });
    return;
  }
  const seen = new Set<string>();
  const clean: Array<{ email: string; label: string | null; modules: string[]; enabled: boolean }> = [];
  for (const item of list) {
    const email = typeof item?.email === 'string' ? item.email.trim().toLowerCase() : '';
    if (!EMAIL_RE.test(email) || email.length > 255) {
      res.status(400).json({ error: `البريد "${email || '(فارغ)'}" غير صالح` });
      return;
    }
    if (seen.has(email)) {
      res.status(400).json({ error: `البريد "${email}" مكرر` });
      return;
    }
    seen.add(email);
    const label = typeof item?.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 100) : null;
    clean.push({ email, label, modules: cleanModules(item?.modules, ALERT_MODULES), enabled: item?.enabled !== false });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM admin_alert_extra_recipients');
    for (const r of clean) {
      await client.query(
        `INSERT INTO admin_alert_extra_recipients (id, email, label, modules, enabled, created_by) VALUES ($1, $2, $3, $4, $5, $6)`,
        [generate16CharId(), r.email, r.label, r.modules, r.enabled, req.user?.email || null]
      );
    }
    await client.query('COMMIT');
    await logAudit(
      req.user?.email || 'admin',
      'عناوين استقبال التنبيهات',
      `تم تحديث عناوين البريد الإضافية لاستقبال تنبيهات المنصة (${clean.length} عنوان)`,
      req.ip,
      req.user?.email || 'المسؤول'
    );
    res.json({ success: true, data: clean });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Save alert recipients error:', error);
    res.status(500).json({ error: 'تعذر حفظ عناوين الاستقبال' });
  } finally {
    client.release();
  }
};

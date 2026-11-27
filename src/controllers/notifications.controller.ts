import { Response } from 'express';
import { AuthRequest } from '../middlewares/security.middleware';
import { pool } from '../config/db';
import { generate16CharId } from '../utils/formatId';
import { logAudit } from '../utils/auditLogger';
import { sendPushToUsers, sendPushToAllTokens } from '../utils/pushNotification';
import { companyTeamUserIds } from '../utils/companyAccess';
import { queueNotificationEmail } from '../utils/notificationEmail';
import { getSmtpSettings } from '../utils/mailer';

// The company app asks with ?audience=company; the customer app sends nothing
const requestedAudience = (req: AuthRequest): 'customer' | 'company' =>
  req.query.audience === 'company' ? 'company' : 'customer';

export const getUserNotifications = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'غير مصرح' });
      return;
    }

    const result = await pool.query(
      `SELECT * FROM notifications WHERE user_id = $1 AND audience = $2 ORDER BY created_at DESC`,
      [String(userId), requestedAudience(req)]
    );

    res.json({
      success: true,
      data: result.rows,
    });
  } catch (error: any) {
    console.error('Error fetching notifications:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء جلب الإشعارات' });
  }
};

export const markNotificationAsRead = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    const notificationId = req.params.id;

    if (!userId) {
      res.status(401).json({ error: 'غير مصرح' });
      return;
    }

    const result = await pool.query(
      `UPDATE notifications SET is_read = true WHERE id = $1 AND user_id = $2 RETURNING *`,
      [notificationId, userId]
    );

    if (result.rows.length === 0) {
      res.status(404).json({ error: 'الإشعار غير موجود' });
      return;
    }

    res.json({
      success: true,
      message: 'تم تحديث حالة الإشعار بنجاح',
      data: result.rows[0],
    });
  } catch (error: any) {
    console.error('Error marking notification as read:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تحديث الإشعار' });
  }
};

/**
 * تسجيل / تحديث توكن Push Notification للمستخدم
 */
export const registerPushToken = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { token, platform, projectId } = req.body;
    // The owner is always the logged-in user; a user id in the body is ignored
    const effectiveUserId: string | null = req.user?.id ? String(req.user.id) : null;
    // The company app says so explicitly; its session token also carries the company audience
    const app = req.body?.app === 'company' || (req.user as any)?.aud === 'sdra-company' ? 'company' : 'customer';

    if (!token || typeof token !== 'string') {
      res.status(400).json({ error: 'التوكن مطلوب وصالح' });
      return;
    }

    if (effectiveUserId) {
      // Delete any previous associations of this device token with ANY account to ensure absolute account isolation
      await pool.query(
        'DELETE FROM push_tokens WHERE token = $1',
        [token]
      );

      await pool.query(
        `INSERT INTO push_tokens (id, user_id, token, platform, project_id, app, is_active, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, true, CURRENT_TIMESTAMP)
         ON CONFLICT (user_id, token) DO UPDATE SET
           is_active = true,
           platform = EXCLUDED.platform,
           project_id = EXCLUDED.project_id,
           app = EXCLUDED.app,
           updated_at = CURRENT_TIMESTAMP`,
        [generate16CharId(), effectiveUserId, token, platform || 'android', projectId || (app === 'company' ? 'sedra-company' : 'sdra-app'), app]
      );

      console.log(`✅ Push token registered & bound to user ${effectiveUserId}: ${token.substring(0, 30)}...`);
    } else {
      const existing = await pool.query('SELECT id FROM push_tokens WHERE token = $1', [token]);
      if (existing.rows.length === 0) {
        await pool.query(
          `INSERT INTO push_tokens (id, user_id, token, platform, project_id, app, is_active, updated_at)
           VALUES ($1, NULL, $2, $3, $4, $5, true, CURRENT_TIMESTAMP)`,
          [generate16CharId(), token, platform || 'android', projectId || 'sdra-app', app]
        );
      } else {
        await pool.query(
          `UPDATE push_tokens SET is_active = true, updated_at = CURRENT_TIMESTAMP WHERE token = $1`,
          [token]
        );
      }
      console.log(`✅ Push token registered (active): ${token.substring(0, 30)}...`);
    }

    res.status(200).json({
      success: true,
      message: 'تم تسجيل التوكن بنجاح',
    });
  } catch (error: any) {
    console.error('Error registering push token:', error);
    res.status(500).json({ error: 'فشل تسجيل التوكن' });
  }
};

/**
 * إرسال إشعار من لوحة التحكم مع Push Notification فعلي
 */
export const sendNotificationByAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { targetType, targetId, title, subtitle, category } = req.body;
    // Opt-in per broadcast: also send the notification by email (in the background)
    const sendEmail = req.body?.sendEmail === true;

    if (!title || !title.trim()) {
      res.status(400).json({ error: 'عنوان الإشعار مطلوب' });
      return;
    }

    const notifTitle = title.trim();
    const notifSub = subtitle ? subtitle.trim() : '';
    const notifCat = category ? category.trim() : 'عام';
    let targetUserIds: string[] = [];

    if (targetType === 'everyone') {
      const allUsers = await pool.query('SELECT id FROM users');
      targetUserIds = allUsers.rows.map(r => r.id);
    } else if (targetType === 'all_users') {
      const usersRes = await pool.query("SELECT id FROM users WHERE role = 'user' OR role = 'client' OR role = 'customer' OR role IS NULL OR role = 'admin'");
      targetUserIds = usersRes.rows.map(r => r.id);
      if (targetUserIds.length === 0) {
        const allU = await pool.query('SELECT id FROM users');
        targetUserIds = allU.rows.map(r => r.id);
      }
    } else if (targetType === 'all_companies') {
      // Owners and active team members of every company; never everyone when no company has a team yet
      const companyTeams = await pool.query(
        `SELECT user_id FROM companies WHERE user_id IS NOT NULL
         UNION
         SELECT user_id FROM company_members WHERE status = 'active' AND user_id IS NOT NULL`
      );
      targetUserIds = companyTeams.rows.map(r => r.user_id).filter(Boolean);
    } else if (targetType === 'specific_user' && targetId) {
      const userRes = await pool.query('SELECT id FROM users WHERE id = $1 OR public_id = $1', [String(targetId).trim()]);
      if (userRes.rows.length > 0) {
        targetUserIds = [userRes.rows[0].id];
      }
    } else if (targetType === 'specific_company' && targetId) {
      const compRes = await pool.query('SELECT * FROM companies WHERE id = $1 OR public_id = $1', [String(targetId).trim()]);

      if (compRes.rows.length > 0) {
        const comp = compRes.rows[0];
        if (comp.user_id) {
          targetUserIds = await companyTeamUserIds(comp.id);
        } else if (comp.pending_owner_email) {
          const userMatch = await pool.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [comp.pending_owner_email]);
          if (userMatch.rows.length > 0) {
            targetUserIds = [userMatch.rows[0].id];
          }
        }
      }
    }

    if (targetUserIds.length === 0) {
      res.status(400).json({ error: 'لم يتم العثور على مستخدمين لإرسال الإشعار إليهم.' });
      return;
    }

    for (const uid of targetUserIds) {
      await pool.query(
        `INSERT INTO notifications (id, user_id, title, subtitle, category, icon, icon_bg, icon_color, is_read)
         VALUES ($1, $2, $3, $4, $5, 'notifications-outline', '#EFF6FF', '#2563EB', false)`,
        [generate16CharId(), uid, notifTitle, notifSub, notifCat]
      );
    }

    let pushResult;
    if (targetType === 'everyone' || targetType === 'all_users') {
      // These notifications are stored for the customer app, so their pushes go there too
      pushResult = await sendPushToAllTokens(
        notifTitle,
        notifSub || notifTitle,
        { type: 'admin_notification', category: notifCat },
        'customer'
      );
    } else {
      pushResult = await sendPushToUsers(
        targetUserIds,
        notifTitle,
        notifSub || notifTitle,
        { type: 'admin_notification', category: notifCat },
        'customer'
      );
    }

    let emailQueued = 0;
    if (sendEmail) {
      const smtp = await getSmtpSettings();
      if (smtp.smtp_enabled === 'true') {
        const recipients = await pool.query(
          `SELECT id, email, name FROM users WHERE id = ANY($1::varchar[]) AND email IS NOT NULL AND email <> ''`,
          [targetUserIds.map(String)]
        );
        const audience = targetType === 'all_companies' || targetType === 'specific_company' ? 'company' : 'customer';
        for (const row of recipients.rows) {
          void queueNotificationEmail({ userId: row.id, email: row.email, name: row.name, title: notifTitle, message: notifSub, category: notifCat, audience, force: true });
          emailQueued++;
        }
      }
    }

    await logAudit(
      req.user?.email || 'admin@sdra.com',
      'إرسال إشعارات المنصة',
      `تم إرسال إشعار بعنوان "${notifTitle}" (الفئة: ${notifCat}) إلى (${targetUserIds.length}) مستهدف — Push: ${pushResult.sent} نجح، ${pushResult.failed} فشل${sendEmail ? ` — بريد: ${emailQueued} في قائمة الإرسال` : ''}`,
      req.ip,
      req.user?.email || 'المسؤول',
      null,
      JSON.stringify({
        targetType,
        targetId,
        title: notifTitle,
        subtitle: notifSub,
        category: notifCat,
        sentCount: targetUserIds.length,
        pushSent: pushResult.sent,
        pushFailed: pushResult.failed,
        recipientUserIds: targetUserIds
      }, null, 2)
    );

    res.status(201).json({
      success: true,
      message: `تم إرسال الإشعار إلى (${targetUserIds.length}) مستهدفين — Push: ${pushResult.sent} وصل${sendEmail ? ` — بريد: ${emailQueued} قيد الإرسال` : ''}`,
      emailQueued,
      sentCount: targetUserIds.length,
      pushSent: pushResult.sent,
      pushFailed: pushResult.failed,
    });
  } catch (error: any) {
    console.error('Error sending admin notification:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء إرسال الإشعار: ' + (error.message || '') });
  }
};

export const getAllAdminNotifications = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await pool.query(`
      SELECT n.*, u.name as user_name, u.email as user_email
      FROM notifications n
      LEFT JOIN users u ON n.user_id = u.id
      ORDER BY n.created_at DESC
      LIMIT 100
    `);

    res.json({
      success: true,
      data: result.rows,
    });
  } catch (error: any) {
    console.error('Error fetching admin notifications:', error);
    res.status(500).json({ error: 'فشل جلب الإشعارات' });
  }
};

export const getPushTokenStats = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const totalTokens = await pool.query('SELECT COUNT(*) FROM push_tokens WHERE is_active = true');
    const androidTokens = await pool.query("SELECT COUNT(*) FROM push_tokens WHERE is_active = true AND platform = 'android'");
    const iosTokens = await pool.query("SELECT COUNT(*) FROM push_tokens WHERE is_active = true AND platform = 'ios'");

    res.json({
      success: true,
      data: {
        total: parseInt(totalTokens.rows[0].count, 10),
        android: parseInt(androidTokens.rows[0].count, 10),
        ios: parseInt(iosTokens.rows[0].count, 10),
      },
    });
  } catch (error: any) {
    console.error('Error fetching push token stats:', error);
    res.status(500).json({ error: 'فشل جلب الإحصائيات' });
  }
};

export const deleteNotification = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const notificationId = req.params.id;

    const result = await pool.query(
      `DELETE FROM notifications WHERE id = $1 RETURNING *`,
      [notificationId]
    );

    if (result.rows.length === 0) {
      res.status(404).json({ error: 'الإشعار غير موجود' });
      return;
    }

    res.json({
      success: true,
      message: 'تم حذف الإشعار بنجاح',
    });
  } catch (error: any) {
    console.error('Error deleting notification:', error);
    res.status(500).json({ error: 'فشل حذف الإشعار' });
  }
};

export const markAllNotificationsAsRead = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.id) {
      res.status(401).json({ error: 'غير مصرح' });
      return;
    }
    const result = await pool.query(
      'UPDATE notifications SET is_read = true WHERE user_id = $1 AND is_read = false AND audience = $2',
      [String(req.user.id), requestedAudience(req)]
    );
    res.json({ success: true, message: 'تم تعليم كل الإشعارات كمقروءة', data: { updated: result.rowCount } });
  } catch (error: any) {
    console.error('Error marking all notifications as read:', error);
    res.status(500).json({ error: 'حدث خطأ أثناء تحديث الإشعارات' });
  }
};

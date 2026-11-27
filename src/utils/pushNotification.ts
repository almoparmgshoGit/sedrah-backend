import { Expo, ExpoPushMessage, ExpoPushTicket } from 'expo-server-sdk';
import { pool } from '../config/db';

const expo = new Expo();

/** The app a device token was registered from (push_tokens.app) */
export type PushApp = 'customer' | 'company';

/**
 * إرسال إشعار Push عبر مصفوفة من التوكنات مباشرة
 */
async function sendPushToTokensList(
  pushTokens: string[],
  title: string,
  body: string,
  data?: Record<string, any>
): Promise<{ sent: number; failed: number }> {
  if (!pushTokens || pushTokens.length === 0) {
    return { sent: 0, failed: 0 };
  }

  const messages: ExpoPushMessage[] = [];
  for (const pushToken of pushTokens) {
    if (!Expo.isExpoPushToken(pushToken)) {
      console.warn(`⚠️ توكن Expo غير صالح: ${pushToken}`);
      continue;
    }

    messages.push({
      to: pushToken,
      sound: 'default',
      title,
      body,
      data: data || {},
      priority: 'high',
      channelId: 'default',
      badge: 1,
    });
  }

  if (messages.length === 0) {
    return { sent: 0, failed: 0 };
  }

  const chunks = expo.chunkPushNotifications(messages);
  let sent = 0;
  let failed = 0;

  for (const chunk of chunks) {
    try {
      const ticketChunk: ExpoPushTicket[] = await expo.sendPushNotificationsAsync(chunk);

      for (let i = 0; i < ticketChunk.length; i++) {
        const ticket = ticketChunk[i];
        if (ticket.status === 'ok') {
          sent++;
        } else {
          failed++;
          // e.g. InvalidCredentials = the app's EAS project has no FCM/APNs key uploaded
          console.warn(`❌ رفض Expo الإشعار (${ticket.details?.error || 'unknown'}): ${ticket.message}`);
          if (ticket.status === 'error' && ticket.details?.error === 'DeviceNotRegistered') {
            const invalidToken = (chunk[i] as any).to;
            await pool.query(
              'UPDATE push_tokens SET is_active = false WHERE token = $1',
              [invalidToken]
            );
            console.log(`🗑️ تم تعطيل التوكن المنتهي: ${invalidToken}`);
          }
        }
      }
    } catch (error) {
      console.error('❌ خطأ أثناء إرسال دفعة الإشعارات:', error);
      failed += chunk.length;
    }
  }

  console.log(`📲 إشعارات Push: ${sent} نجاح، ${failed} فشل من إجمالي ${pushTokens.length} جهاز`);
  return { sent, failed };
}

/**
 * إرسال إشعار Push فعلي لمستخدمين محددين بواسطة الـ user_id
 */
export async function sendPushToUsers(
  userIds: string[],
  title: string,
  body: string,
  data?: Record<string, any>,
  // Only devices of this app; left out (staff alerts) reaches every device of the users
  app?: PushApp
): Promise<{ sent: number; failed: number }> {
  if (!userIds || userIds.length === 0) {
    return { sent: 0, failed: 0 };
  }

  try {
    const tokensResult = await pool.query(
      `SELECT DISTINCT token FROM push_tokens
       WHERE user_id = ANY($1::varchar[]) AND is_active = true AND ($2::varchar IS NULL OR app = $2::varchar)`,
      [userIds.map(String), app || null]
    );

    // Only devices signed in to these accounts; a user without one simply gets no push
    const pushTokens = tokensResult.rows.map(r => r.token).filter(Boolean);

    if (pushTokens.length === 0) {
      console.log(`⚠️ لا توجد أي أجهزة نشطة متاحة حالياً للمستخدمين: [${userIds.join(', ')}]`);
      return { sent: 0, failed: 0 };
    }

    console.log(`📲 إرسال Push Notification إلى (${pushTokens.length}) جهاز للمستخدمين: [${userIds.join(', ')}]`);
    return await sendPushToTokensList(pushTokens, title, body, data);
  } catch (error) {
    console.error('❌ خطأ في sendPushToUsers:', error);
    return { sent: 0, failed: userIds.length };
  }
}

/**
 * إرسال إشعار Push عام لجميع الأجهزة والتوكنات النشطة المسجلة في النظام
 */
export async function sendPushToAllTokens(
  title: string,
  body: string,
  data?: Record<string, any>,
  app?: PushApp
): Promise<{ sent: number; failed: number }> {
  try {
    const tokensResult = await pool.query(
      `SELECT DISTINCT token FROM push_tokens WHERE is_active = true AND ($1::varchar IS NULL OR app = $1::varchar)`,
      [app || null]
    );

    const pushTokens = tokensResult.rows.map(r => r.token).filter(Boolean);
    if (pushTokens.length === 0) {
      console.log('⚠️ لا توجد أجهزة مسجلة في النظام حالياً لإرسال إشعار عام إليها');
      return { sent: 0, failed: 0 };
    }

    return await sendPushToTokensList(pushTokens, title, body, data);
  } catch (error) {
    console.error('❌ خطأ في sendPushToAllTokens:', error);
    return { sent: 0, failed: 0 };
  }
}

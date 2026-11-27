import { pool } from '../config/db';
import { getSmtpSettings, sendPlatformEmail } from './mailer';

/*
 * Email copy of the notifications: every in-app notification (customers and companies) and every
 * platform alert (admins) can also be sent by email. Emails go through a small background queue so
 * the request that raised the notification never waits for the SMTP server, and a failed email
 * never breaks it.
 */

export type EmailAudience = 'customer' | 'company' | 'admin';

/** Setting key that turns email on/off for each audience. Missing = on. */
export const EMAIL_AUDIENCE_SETTINGS: Record<EmailAudience, string> = {
  customer: 'notify_email_customers',
  company: 'notify_email_companies',
  admin: 'notify_email_admins',
};
/** Setting key for push of platform alerts to the admins' devices. Missing = on. */
export const ADMIN_PUSH_SETTING = 'notify_push_admins';

// Conversations send a notification per message: at most one email per person per conversation type in this window
const CHATTY_CATEGORIES = new Set(['chat', 'chats', 'support', 'tickets']);
const CHATTY_WINDOW_MS = 15 * 60 * 1000;
// The same title to the same person twice in this window is one email
const DUPLICATE_WINDOW_MS = 2 * 60 * 1000;

const MAX_QUEUE = 5000;
const CONCURRENCY = 2;
const SETTINGS_TTL_MS = 30 * 1000;

let settingsCache: { at: number; value: Record<string, string> } | null = null;
async function cachedSettings(): Promise<Record<string, string>> {
  if (settingsCache && Date.now() - settingsCache.at < SETTINGS_TTL_MS) return settingsCache.value;
  const value = await getSmtpSettings();
  settingsCache = { at: Date.now(), value };
  return value;
}

const isOn = (settings: Record<string, string>, key: string) => settings[key] !== 'false';

/** Whether platform alerts should also be pushed to the admins' devices */
export async function adminPushEnabled(): Promise<boolean> {
  return isOn(await cachedSettings(), ADMIN_PUSH_SETTING);
}

const escapeHtml = (value: unknown) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const isEmail = (value: unknown): value is string =>
  typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());

const recent = new Map<string, number>();
function throttled(key: string, windowMs: number): boolean {
  const now = Date.now();
  const last = recent.get(key);
  if (last && now - last < windowMs) return true;
  recent.set(key, now);
  if (recent.size > 20000) {
    for (const [k, at] of recent) if (now - at > CHATTY_WINDOW_MS) recent.delete(k);
  }
  return false;
}

interface QueuedEmail {
  to: string;
  name: string;
  title: string;
  message: string;
  audience: EmailAudience;
}

const queue: QueuedEmail[] = [];
let running = 0;

function pump() {
  while (running < CONCURRENCY && queue.length > 0) {
    const job = queue.shift()!;
    running++;
    deliver(job)
      .catch(err => console.error('[NotificationEmail] send failed:', err))
      .finally(() => {
        running--;
        pump();
      });
  }
}

const AUDIENCE_TAGLINE: Record<EmailAudience, string> = {
  customer: 'إشعار جديد',
  company: 'إشعار لشركتكم',
  admin: 'تنبيه من لوحة التحكم',
};

async function deliver(job: QueuedEmail): Promise<void> {
  const settings = await cachedSettings();
  const vars = {
    user_name: escapeHtml(job.name || (job.audience === 'company' ? 'شريكنا العزيز' : 'عزيزنا العميل')),
    title: escapeHtml(job.title),
    // The subject line is plain text, so it gets the title as is
    subject_title: job.title.replace(/[\r\n]+/g, ' ').slice(0, 200),
    message: escapeHtml(job.message).replace(/\n/g, '<br>'),
    tagline: AUDIENCE_TAGLINE[job.audience],
    website_url: escapeHtml(settings.website_url || ''),
  };
  await sendPlatformEmail({
    to: job.to,
    templateKey: 'notification',
    variables: vars,
    fallbackSubject: '{{subject_title}} — {{platform_name}}',
    fallbackHtml: DEFAULT_NOTIFICATION_EMAIL_HTML,
  });
}

/**
 * Queues the email copy of a notification. Checks the SMTP switch and the audience setting,
 * skips accounts without a real email and throttles conversation notifications. Never throws.
 */
export async function queueNotificationEmail(opts: {
  userId?: string | null;
  email?: string | null;
  name?: string | null;
  title: string;
  message?: string;
  category?: string;
  audience: EmailAudience;
  /** Sent by an admin on purpose (broadcast): ignores the audience switch and the throttling */
  force?: boolean;
}): Promise<void> {
  try {
    const settings = await cachedSettings();
    if (settings.smtp_enabled !== 'true') return;
    if (!opts.force && !isOn(settings, EMAIL_AUDIENCE_SETTINGS[opts.audience])) return;

    let email = opts.email;
    let name = opts.name;
    if ((!email || !name) && opts.userId) {
      const res = await pool.query('SELECT email, name FROM users WHERE id = $1', [opts.userId]);
      email = email || res.rows[0]?.email;
      name = name || res.rows[0]?.name;
    }
    if (!isEmail(email)) return;
    const to = email.trim();

    if (!opts.force) {
      const who = `${opts.audience}:${to.toLowerCase()}`;
      if (opts.category && CHATTY_CATEGORIES.has(opts.category) && throttled(`${who}|cat:${opts.category}`, CHATTY_WINDOW_MS)) return;
      if (throttled(`${who}|title:${opts.title}`, DUPLICATE_WINDOW_MS)) return;
    }

    if (queue.length >= MAX_QUEUE) {
      console.warn('[NotificationEmail] queue full, email dropped for', to);
      return;
    }
    queue.push({ to, name: name || '', title: opts.title, message: opts.message || '', audience: opts.audience });
    pump();
  } catch (err) {
    console.error('[NotificationEmail] queue error:', err);
  }
}

export const DEFAULT_NOTIFICATION_EMAIL_HTML = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>{{title}}</title>
</head>
<body style="margin:0;padding:0;background:#F4F5F2;font-family:Tahoma,Arial,sans-serif;direction:rtl;text-align:right;">
  <div style="max-width:560px;margin:0 auto;padding:32px 16px;">
    <div style="background:#FFFFFF;border-radius:16px;overflow:hidden;border:1px solid #E5E7EB;">
      <div style="background:#202923;padding:24px 28px;text-align:center;">
        <div style="color:#C8A96A;font-size:20px;font-weight:700;">{{platform_name}}</div>
        <div style="color:#D1D5DB;font-size:12px;margin-top:6px;">{{tagline}}</div>
      </div>
      <div style="padding:28px;">
        <div style="font-size:14px;color:#334155;margin-bottom:12px;">مرحباً {{user_name}}،</div>
        <div style="font-size:18px;font-weight:700;color:#0F172A;margin-bottom:10px;">{{title}}</div>
        <div style="font-size:14px;line-height:1.9;color:#475569;">{{message}}</div>
        <div style="margin-top:24px;padding:12px 14px;background:#FAF6ED;border:1px solid #E8DCBE;border-radius:10px;font-size:12px;color:#64748B;">
          يمكنك متابعة التفاصيل من داخل التطبيق.
        </div>
      </div>
      <div style="padding:16px 28px;border-top:1px solid #F1F5F9;text-align:center;font-size:11px;color:#94A3B8;">
        {{platform_name}} © {{current_year}} — للدعم: <a href="mailto:{{support_email}}" style="color:#202923;">{{support_email}}</a>
      </div>
    </div>
  </div>
</body>
</html>`;

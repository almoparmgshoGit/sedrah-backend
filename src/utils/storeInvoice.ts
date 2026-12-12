// The store order invoice, as approved in Figma: a thermal receipt for an 80mm roll.
// One template serves both the printed receipt (admin dashboard) and the copy emailed to the
// customer, so both always show the same thing. Returns are internal and never appear on it.
import fs from 'fs';
import path from 'path';
import { pool } from '../config/db';
import { getSmtpSettings, sendPlatformEmail } from './mailer';

const LOGO_PATH = path.join(__dirname, '../../assets/brand/sdra-logo.png');
const LOGO_CID = 'sdra-logo@sedrah';
const TIME_ZONE = 'Africa/Cairo';

let logoCache: Buffer | null | undefined;
const readLogo = (): Buffer | null => {
  if (logoCache !== undefined) return logoCache;
  try {
    logoCache = fs.readFileSync(LOGO_PATH);
  } catch (error) {
    console.error('[Invoice] Store logo not found at', LOGO_PATH, error);
    logoCache = null;
  }
  return logoCache;
};

const esc = (value: unknown): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** A left-to-right fragment (number, phone, code) kept whole inside Arabic text */
const ltrSpan = (html: string) => `<span dir="ltr" style="direction:ltr;unicode-bidi:isolate;white-space:nowrap;">${html}</span>`;

export const invoiceNumber = (orderNumber: string) => `INV-${String(orderNumber || '').replace(/^ORD-/i, '')}`;

export interface InvoiceOrder {
  id: string;
  order_number: string;
  created_at: string | Date;
  customer_name: string;
  customer_phone: string;
  customer_address: string;
  governorate_name: string | null;
  customer_email: string | null;
  notes: string | null;
  subtotal: number;
  shipping_fee: number;
  discount_amount: number;
  coupon_code: string | null;
  total: number;
  items: { product_name: string; color: string | null; size: string | null; price: number; quantity: number; total_price: number }[];
}

/** An order with everything its invoice shows; null when it does not exist */
export const loadInvoiceOrder = async (orderId: string): Promise<InvoiceOrder | null> => {
  const res = await pool.query(
    `SELECT o.*, g.name AS governorate_name, u.email AS customer_email,
            COALESCE((SELECT JSON_AGG(i.* ORDER BY i.product_name) FROM store_order_items i WHERE i.order_id = o.id), '[]') AS items
     FROM store_orders o
     LEFT JOIN governorates g ON g.id = o.governorate_id
     LEFT JOIN users u ON u.id = o.user_id
     WHERE o.id = $1`,
    [orderId]
  );
  const o = res.rows[0];
  if (!o) return null;
  return {
    ...o,
    subtotal: Number(o.subtotal) || 0,
    shipping_fee: Number(o.shipping_fee) || 0,
    discount_amount: Number(o.discount_amount) || 0,
    total: Number(o.total) || 0,
    items: (o.items || []).map((i: any) => ({
      ...i,
      price: Number(i.price) || 0,
      quantity: Number(i.quantity) || 0,
      total_price: Number(i.total_price) || 0,
    })),
  };
};

const formatDateParts = (value: string | Date) => {
  const d = new Date(value);
  if (isNaN(d.getTime())) return { date: '-', time: '-' };
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: TIME_ZONE, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true,
    }).formatToParts(d).map((p) => [p.type, p.value])
  );
  const period = String(parts.dayPeriod || '').toLowerCase().startsWith('p') ? 'م' : 'ص';
  return { date: `${parts.day} / ${parts.month} / ${parts.year}`, time: `${parts.hour}:${parts.minute} ${period}` };
};

type InvoiceMode = 'print' | 'email';

/**
 * The receipt markup. Built from tables with inline styles so email clients render it like the
 * printed copy. `scale` enlarges every size for the email, which is read on a screen.
 */
const renderReceipt = (order: InvoiceOrder, opts: { mode: InvoiceMode; logoSrc: string; currency: string; scale: number }) => {
  const s = opts.scale;
  const px = (n: number) => `${Math.round(n * s * 10) / 10}px`;
  const money = (n: number, sign = '') => `${ltrSpan(`${sign}${Math.round(n).toLocaleString('en-US')}`)} ${esc(opts.currency)}`;
  // The invoice has its own font (Tajawal), apart from the dashboard's Somar: its open letters stay
  // legible at receipt sizes. Heavy weights smudge on thermal paper, so text stays at 500-800.
  const font = `font-family:SdraInvoice,Tajawal,Tahoma,Arial,sans-serif;`;
  const fpx = (n: number) => px(n * 1.1);
  const { date, time } = formatDateParts(order.created_at);
  const pieces = order.items.reduce((sum, i) => sum + i.quantity, 0);
  const dashed = `<tr><td style="border-top:${px(1.5)} dashed #000;font-size:0;line-height:0;padding:0;">&nbsp;</td></tr>`;
  const gap = (h: number) => `<tr><td style="height:${px(h)};font-size:0;line-height:0;">&nbsp;</td></tr>`;
  const pill = (label: string, dark: boolean, size: number) =>
    `<table role="presentation" align="center" cellpadding="0" cellspacing="0" style="margin:0 auto;"><tr><td style="${font}background:${dark ? '#000' : '#e6e6e6'};color:${dark ? '#fff' : '#000'};font-size:${fpx(size)};font-weight:700;padding:${px(2)} ${px(22)} ${px(4)};border-radius:${px(8)};text-align:center;">${label}</td></tr></table>`;

  const customerRows = [
    ['الاسم', esc(order.customer_name)],
    ['رقم الهاتف', order.customer_phone ? ltrSpan(esc(order.customer_phone)) : ''],
    ['المحافظة', esc(order.governorate_name)],
    ['العنوان', esc(order.customer_address)],
  ]
    .filter(([, v]) => v)
    .map(([l, v]) => `<tr>
        <td style="${font}font-size:${fpx(11.5)};font-weight:500;width:${px(70)};vertical-align:top;padding:${px(1.5)} 0;">${esc(l)}</td>
        <td style="${font}font-size:${fpx(11.5)};font-weight:600;width:${px(10)};vertical-align:top;text-align:center;padding:${px(1.5)} 0;">:</td>
        <td style="${font}font-size:${fpx(11.5)};font-weight:700;vertical-align:top;padding:${px(1.5)} 0;">${v}</td>
      </tr>`)
    .join('');

  const cell = (content: string, o: { w?: number; align?: string; color?: string; weight?: number; size?: number; bg?: string; first?: boolean; last?: boolean; nowrap?: boolean } = {}) =>
    `<td style="${font}${o.w ? `width:${px(o.w)};` : ''}text-align:${o.align || 'right'};font-size:${fpx(o.size || 10)};${o.nowrap ? 'white-space:nowrap;' : ''}font-weight:${o.weight || 600};color:${o.color || '#000'};padding:${px(4)} ${px(3)};vertical-align:middle;${o.bg ? `background:${o.bg};` : ''}${o.first ? `border-radius:0 ${px(6)} ${px(6)} 0;` : ''}${o.last ? `border-radius:${px(6)} 0 0 ${px(6)};` : ''}">${content}</td>`;
  const W = { n: 14, price: 56, qty: 30, total: 58 };
  const headRow = `<tr>
      ${cell('#', { w: W.n, align: 'center', color: '#fff', bg: '#000', size: 9, nowrap: true, first: true })}
      ${cell('المنتج', { color: '#fff', bg: '#000', size: 9, nowrap: true })}
      ${cell('سعر الوحدة', { w: W.price, align: 'center', color: '#fff', bg: '#000', size: 9, nowrap: true })}
      ${cell('الكمية', { w: W.qty, align: 'center', color: '#fff', bg: '#000', size: 9, nowrap: true })}
      ${cell('الإجمالي', { w: W.total, align: 'left', color: '#fff', bg: '#000', size: 9, nowrap: true, last: true })}
    </tr>`;
  const itemRows = order.items
    .map((item, idx) => {
      const bg = idx % 2 === 1 ? '#e6e6e6' : undefined;
      const variant = [item.color ? `اللون: ${esc(item.color)}` : '', item.size ? `المقاس: ${esc(item.size)}` : ''].filter(Boolean).join(' - ');
      const product = `<div style="font-weight:700;font-size:${fpx(10.5)};line-height:1.35;">${esc(item.product_name)}</div>${variant ? `<div style="font-weight:600;font-size:${fpx(8.5)};color:#333;line-height:1.3;">${variant}</div>` : ''}`;
      return `<tr>
          ${cell(String(idx + 1), { w: W.n, align: 'center', bg, first: true })}
          ${cell(product, { bg })}
          ${cell(money(item.price), { w: W.price, align: 'center', bg })}
          ${cell(String(item.quantity), { w: W.qty, align: 'center', bg, size: 11 })}
          ${cell(money(item.total_price), { w: W.total, align: 'left', bg, last: true })}
        </tr>`;
    })
    .join(`<tr><td colspan="5" style="height:${px(3)};font-size:0;line-height:0;">&nbsp;</td></tr>`);

  const totalRow = (label: string, value: string) => `<tr>
      <td style="${font}font-size:${fpx(11.5)};font-weight:600;padding:${px(1)} ${px(4)};">${label}</td>
      <td style="${font}font-size:${fpx(12.5)};font-weight:700;padding:${px(1)} ${px(4)};text-align:left;white-space:nowrap;">${value}</td>
    </tr>`;
  const discountLabel = order.coupon_code ? `خصم كوبون (${esc(order.coupon_code)})` : 'خصم';

  // Printers draw the title over the box border; email clients get it inside the box
  const notesTitle = `<span style="${font}display:inline-block;background:#e6e6e6;font-size:${fpx(11.5)};font-weight:700;padding:${px(1)} ${px(16)} ${px(3)};border-radius:${px(8)};">ملاحظات الطلب</span>`;
  const notes = order.notes
    ? `${gap(opts.mode === 'print' ? 14 : 10)}<tr><td>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:${px(1.5)} solid #000;border-radius:${px(8)};">
          <tr><td style="text-align:center;padding:0 ${px(8)};${opts.mode === 'print' ? `transform:translateY(-${px(11)});` : `padding-top:${px(6)};`}">${notesTitle}</td></tr>
          <tr><td style="${font}text-align:center;font-size:${fpx(11)};font-weight:600;line-height:1.6;padding:${opts.mode === 'print' ? '0' : px(4)} ${px(10)} ${px(8)};">${esc(order.notes)}</td></tr>
        </table>
      </td></tr>`
    : '';

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="${font}color:#000;direction:rtl;border-collapse:separate;">
    <tr><td style="text-align:center;"><img src="${opts.logoSrc}" alt="سدرة" width="${Math.round(118 * s)}" style="width:${px(118)};height:auto;display:inline-block;border:0;" /></td></tr>
    ${gap(4)}
    <tr><td style="${font}text-align:center;font-size:${fpx(22)};font-weight:800;line-height:1.3;">متجر سـدرة</td></tr>
    ${gap(6)}
    <tr><td>${pill('فاتورة', true, 15)}</td></tr>
    ${gap(7)}
    <tr><td style="${font}text-align:center;font-size:${fpx(11)};"><span style="font-weight:500;">رقم الفاتورة:</span> <span style="font-weight:700;direction:ltr;unicode-bidi:embed;">${esc(invoiceNumber(order.order_number))}</span></td></tr>
    ${gap(4)}
    <tr><td style="${font}text-align:center;font-size:${fpx(10.5)};">
      <span style="font-weight:500;">التاريخ:</span> <span style="font-weight:700;direction:ltr;unicode-bidi:embed;">${date}</span>
      <span style="display:inline-block;border-right:${px(1.5)} solid #000;height:${px(13)};vertical-align:middle;margin:0 ${px(9)};"></span>
      <span style="font-weight:500;">الوقت:</span> <span style="font-weight:700;">${time}</span>
    </td></tr>
    ${gap(8)}${dashed}${gap(8)}
    <tr><td>${pill('بيانات العميل', false, 11.5)}</td></tr>
    ${gap(5)}
    <tr><td style="padding:0 ${px(4)};"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${customerRows}</table></td></tr>
    ${gap(8)}${dashed}${gap(8)}
    <tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:separate;">${headRow}<tr><td colspan="5" style="height:${px(3)};font-size:0;line-height:0;">&nbsp;</td></tr>${itemRows}</table></td></tr>
    ${gap(8)}${dashed}${gap(6)}
    <tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0">
      ${totalRow(`المجموع الفرعي (${pieces} ${pieces === 1 ? 'قطعة' : pieces === 2 ? 'قطعتان' : pieces <= 10 ? 'قطع' : 'قطعة'})`, money(order.subtotal))}
      ${order.discount_amount > 0 ? totalRow(discountLabel, money(order.discount_amount, '- ')) : ''}
      ${totalRow('مصاريف الشحن', order.shipping_fee > 0 ? money(order.shipping_fee) : 'مجاناً')}
    </table></td></tr>
    ${gap(6)}
    <tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#000;border-radius:${px(8)};">
      <tr>
        <td style="${font}color:#fff;font-size:${fpx(14)};font-weight:800;padding:${px(5)} ${px(10)} ${px(7)};">الإجمالي المستحق</td>
        <td style="${font}color:#fff;font-size:${fpx(16.5)};font-weight:800;padding:${px(5)} ${px(10)} ${px(7)};text-align:left;white-space:nowrap;">${money(order.total)}</td>
      </tr>
    </table></td></tr>
    ${notes}
    ${gap(12)}
    <tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
      <td style="width:22%;"><div style="border-top:${px(1.5)} solid #000;"></div></td>
      <td style="${font}text-align:center;font-size:${fpx(12.5)};font-weight:700;white-space:nowrap;padding:0 ${px(8)};">شكراً لتسوقك من متجر سدرة</td>
      <td style="width:22%;"><div style="border-top:${px(1.5)} solid #000;"></div></td>
    </tr></table></td></tr>
  </table>`;
};

const getCurrency = async () => {
  const settings = await getSmtpSettings();
  return { settings, currency: settings.currency || 'ج.م' };
};

/** A complete page for an 80mm thermal printer; fonts load from the dashboard that prints it */
export const renderInvoicePrintHtml = async (order: InvoiceOrder): Promise<string> => {
  const { currency } = await getCurrency();
  const logo = readLogo();
  const logoSrc = logo ? `data:image/png;base64,${logo.toString('base64')}` : '';
  const face = (weight: string, file: string) =>
    `@font-face{font-family:'SdraInvoice';src:url('/fonts/${file}') format('truetype');font-weight:${weight};}`;
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8" />
<title>فاتورة ${esc(invoiceNumber(order.order_number))}</title>
<style>
${face('500', 'Tajawal-Medium.ttf')}${face('600 700', 'Tajawal-Bold.ttf')}${face('800 900', 'Tajawal-ExtraBold.ttf')}
/* "80mm auto" is not valid CSS and makes browsers fall back to A4/Letter. The dashboard replaces
   this height with the receipt's measured length before printing. */
@page { size: 80mm 297mm; margin: 0; }
html, body { margin: 0; padding: 0; background: #fff; }
* { -webkit-print-color-adjust: exact; print-color-adjust: exact; box-sizing: border-box; }
.receipt { width: 72mm; margin: 0 auto; padding: 4mm 0 8mm; }
@media screen { body { background: #f3f3f3; } .receipt { background: #fff; margin: 16px auto; padding: 6mm 4mm 10mm; width: 80mm; box-shadow: 0 2px 12px rgba(0,0,0,.12); } }
</style>
</head>
<body><div class="receipt">${renderReceipt(order, { mode: 'print', logoSrc, currency, scale: 1 })}</div></body>
</html>`;
};

export const renderInvoiceEmailHtml = (order: InvoiceOrder, currency: string, settings: Record<string, string>) => {
  const scale = 1.4;
  const font = 'font-family:Tajawal,Tahoma,Arial,sans-serif;';
  const contact = [settings.support_phone ? `هاتف: ${ltrSpan(esc(settings.support_phone))}` : '', settings.support_email ? ltrSpan(esc(settings.support_email)) : '']
    .filter(Boolean)
    .join(' — ');
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><link href="https://fonts.googleapis.com/css2?family=Tajawal:wght@500;700;800&display=swap" rel="stylesheet" /></head>
<body style="margin:0;padding:0;background:#f3f3f3;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f3f3;direction:rtl;"><tr><td align="center" style="padding:24px 12px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:440px;">
    <tr><td style="${font}font-size:15px;color:#202923;line-height:1.8;text-align:right;padding:0 4px 14px;">
      مرحباً ${esc(order.customer_name)}،<br />
      شكراً لطلبك من متجر سدرة. هذه فاتورة طلبك رقم <b>${ltrSpan(`#${esc(order.order_number)}`)}</b>.
    </td></tr>
    <tr><td style="background:#ffffff;border:1px solid #e2e2e2;border-radius:12px;padding:22px 18px 26px;">
      ${renderReceipt(order, { mode: 'email', logoSrc: `cid:${LOGO_CID}`, currency, scale })}
    </td></tr>
    <tr><td style="${font}font-size:12px;color:#7a7f79;text-align:center;line-height:1.8;padding:14px 4px 0;">
      ${contact ? `${contact}<br />` : ''}هذه رسالة تلقائية من متجر سدرة.
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;
};

export type InvoiceEmailResult =
  | { sent: true; to: string }
  | { sent: false; reason: 'not_found' | 'no_email' | 'invalid_email' | 'smtp_disabled' | 'send_failed'; to?: string };

const EMAIL_PATTERN = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/;

/** Emails the invoice of an order to its customer, or to `toOverride` when given */
export const sendOrderInvoiceEmail = async (orderId: string, toOverride?: string): Promise<InvoiceEmailResult> => {
  const order = await loadInvoiceOrder(orderId);
  if (!order) return { sent: false, reason: 'not_found' };
  const to = String(toOverride || order.customer_email || '').trim();
  if (!to) return { sent: false, reason: 'no_email' };
  if (to.length > 254 || !EMAIL_PATTERN.test(to)) return { sent: false, reason: 'invalid_email', to };

  const { settings, currency } = await getCurrency();
  if (settings.smtp_enabled !== 'true' || !settings.smtp_host || !settings.smtp_port) return { sent: false, reason: 'smtp_disabled', to };

  const logo = readLogo();
  const ok = await sendPlatformEmail({
    to,
    fallbackSubject: `فاتورة طلبك #${order.order_number} من متجر سدرة`,
    fallbackHtml: renderInvoiceEmailHtml(order, currency, settings),
    attachments: logo ? [{ filename: 'sdra-logo.png', content: logo, cid: LOGO_CID }] : undefined,
  });
  return ok ? { sent: true, to } : { sent: false, reason: 'send_failed', to };
};

/** For an order just placed: emails its invoice in the background, never failing the order */
export const emailInvoiceInBackground = (orderId: string) => {
  sendOrderInvoiceEmail(orderId)
    .then((result) => {
      if (!result.sent && result.reason !== 'no_email' && result.reason !== 'smtp_disabled') {
        console.warn(`[Invoice] Invoice email for order ${orderId} not sent: ${result.reason}`);
      }
    })
    .catch((error) => console.error(`[Invoice] Invoice email for order ${orderId} failed:`, error));
};

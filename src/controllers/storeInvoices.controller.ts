// Store order invoices in the admin dashboard: the printable receipt and sending it by email.
import { Response } from 'express';
import { AuthRequest } from '../middlewares/security.middleware';
import { logAudit } from '../utils/auditLogger';
import { invoiceNumber, loadInvoiceOrder, renderInvoicePrintHtml, sendOrderInvoiceEmail } from '../utils/storeInvoice';

/** The receipt page of an order, ready to print; answers { html } */
export const adminGetStoreInvoice = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const order = await loadInvoiceOrder(String(req.params.id));
    if (!order) {
      res.status(404).json({ error: 'الطلب غير موجود' });
      return;
    }
    const html = await renderInvoicePrintHtml(order);
    res.json({ success: true, data: { html, invoice_number: invoiceNumber(order.order_number), customer_email: order.customer_email } });
  } catch (error) {
    console.error('Error rendering store invoice:', error);
    res.status(500).json({ error: 'فشل تجهيز الفاتورة' });
  }
};

const EMAIL_ERRORS: Record<string, { status: number; message: string }> = {
  not_found: { status: 404, message: 'الطلب غير موجود' },
  no_email: { status: 400, message: 'لا يوجد بريد إلكتروني لهذا العميل، اكتب البريد المراد الإرسال إليه' },
  invalid_email: { status: 400, message: 'البريد الإلكتروني غير صالح' },
  smtp_disabled: { status: 409, message: 'إرسال البريد غير مفعّل، فعّل إعدادات SMTP من صفحة الإعدادات أولاً' },
  send_failed: { status: 502, message: 'تعذر إرسال البريد، تحقق من إعدادات SMTP وحاول مرة أخرى' },
};

/** Emails an order's invoice to its customer, or to the address given in { email } */
export const adminEmailStoreInvoice = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const email = req.body?.email ? String(req.body.email).trim() : undefined;
    const result = await sendOrderInvoiceEmail(String(req.params.id), email);
    if (!result.sent) {
      const err = EMAIL_ERRORS[result.reason];
      res.status(err.status).json({ error: err.message });
      return;
    }
    const actor = req.user?.email || 'المسؤول';
    await logAudit(actor, 'إرسال فاتورة طلب متجر', `تم إرسال فاتورة الطلب إلى ${result.to}`, req.ip, actor, null,
      JSON.stringify({ orderId: String(req.params.id), to: result.to }));
    res.json({ success: true, message: `تم إرسال الفاتورة إلى ${result.to}`, data: { to: result.to } });
  } catch (error) {
    console.error('Error emailing store invoice:', error);
    res.status(500).json({ error: 'فشل إرسال الفاتورة' });
  }
};

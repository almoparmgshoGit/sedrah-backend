// Rules shared by orders placed from the app and orders an admin places or edits from the dashboard,
// so both charge the same prices, shipping and stock.
import crypto from 'crypto';
import type { StockAdjustResult } from './productStock';

export const MAX_ORDER_LINES = 50;
export const MAX_ITEM_QUANTITY = 100;

// Mirrors the fee published by getGovernorates, so the charged amount never comes from the client
export const calculateShippingFee = async (client: any, governorateId: unknown): Promise<number> => {
  const settingsRes = await client.query("SELECT key, value FROM settings WHERE key IN ('shipping_mode', 'unified_shipping_fee')");
  const settings: Record<string, string> = {};
  for (const row of settingsRes.rows) settings[row.key] = row.value;

  if ((settings['shipping_mode'] || 'unified') === 'unified') {
    return parseFloat(settings['unified_shipping_fee'] ?? '50') || 0;
  }

  const govRes = governorateId
    ? await client.query('SELECT shipping_fee FROM governorates WHERE id = $1', [String(governorateId)])
    : { rows: [] };
  const fee = govRes.rows[0]?.shipping_fee;
  return fee !== null && fee !== undefined ? parseFloat(fee) : 50;
};

export function generateOrderNumber(): string {
  return `ORD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

const parseJsonArray = (value: any): any[] => {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

// Same rule as the product screen: a color with its own price overrides the product price
export const resolveItemPrice = (product: any, color: unknown): number => {
  const colorName = typeof color === 'object' && color !== null ? (color as any).name : color;
  if (colorName) {
    const match = parseJsonArray(product.colors).find((c: any) => (typeof c === 'object' && c !== null ? c.name : c) === colorName);
    const colorPrice = match && typeof match === 'object' ? Number(match.price) : 0;
    if (colorPrice > 0) return colorPrice;
  }
  return parseFloat(product.discount_price || product.price);
};

// Color/size as stored on an order line: the name, or null when the product has none
export const variantText = (value: unknown): string | null => {
  if (typeof value === 'object' && value !== null) return (value as any).name || JSON.stringify(value);
  const text = value === undefined || value === null ? '' : String(value).trim();
  return text || null;
};

// Returns an error message, or null when the line items are acceptable
export const validateOrderItems = (items: unknown): string | null => {
  if (!items || !Array.isArray(items) || items.length === 0) return 'السلة فارغة';
  if (items.length > MAX_ORDER_LINES) return 'عدد المنتجات في الطلب كبير جداً';
  const hasInvalidQuantity = items.some((item: any) => {
    const qty = item?.quantity === undefined ? 1 : Number(item.quantity);
    return !Number.isInteger(qty) || qty < 1 || qty > MAX_ITEM_QUANTITY;
  });
  return hasInvalidQuantity ? 'كمية المنتج غير صالحة' : null;
};

// Returns an error message, or null when the customer details are acceptable
export const validateCustomer = (body: any): string | null => {
  const { customer_name, customer_phone, customer_address, notes } = body || {};
  if (!customer_name || !customer_phone || !customer_address
    || typeof customer_name !== 'string' || typeof customer_phone !== 'string' || typeof customer_address !== 'string'
    || !customer_name.trim() || !customer_address.trim()) {
    return 'يرجى إكمال بيانات العميل (الاسم، الهاتف، العنوان)';
  }
  if (customer_name.length > 255 || customer_address.length > 1000 || (notes && String(notes).length > 2000)
    || !/^\+?[0-9\s-]{7,20}$/.test(customer_phone.trim())) {
    return 'بيانات العميل غير صالحة، تأكد من رقم الهاتف والعنوان';
  }
  return null;
};

export const stockErrorMessage = (
  productName: string,
  color: string | null,
  size: string | null,
  stockRes: StockAdjustResult | null
): string => {
  const variantLabel = [color, size].filter(Boolean).join(' / ');
  if (stockRes && !stockRes.ok && stockRes.reason === 'unknown_variant') {
    return `الاختيار "${variantLabel}" من "${productName}" لم يعد متوفراً`;
  }
  if (stockRes && !stockRes.ok && stockRes.available > 0) {
    return `المتوفر من "${productName}"${variantLabel ? ` (${variantLabel})` : ''} ${stockRes.available} قطعة فقط`;
  }
  return `"${productName}"${variantLabel ? ` (${variantLabel})` : ''} نفدت الكمية`;
};

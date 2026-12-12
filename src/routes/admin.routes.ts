import { setCompanySuspension } from '../controllers/companySuspension.controller';
import { Router } from 'express';
import { getCompanyStatement, settleCompanyCommission } from '../controllers/settlements.controller';
import { listReceipts, getReceipt, reviewReceipt } from '../controllers/receipts.controller';
import {
  getAllUsers,
  getUserDetails,
  createUserByAdmin,
  lookupUserByEmail,
  updateUserByAdmin,
  banUserByAdmin,
  setCompanyOwner,
  deleteUserByAdmin,
  getAllBookings,
  updateBookingStatusByAdmin,
  updateTripStageByAdmin,
  getBookingStagesByAdmin,
  getAllCompanies,
  getAllPackagesByAdmin,
  syncPackagePriceFromRooms,
  getAllCities,
  getAllReviews,
  deleteReviewByAdmin,
  toggleHideReviewByAdmin,
  getAuditLogs,
  getSettings,
  updateSettings,
  testSmtpConnection,
  getPlatformEarnings,
  adminGetCategories,
  adminCreateCategory,
  adminUpdateCategory,
  adminDeleteCategory,
  adminGetProducts,
  adminCreateProduct,
  adminUpdateProduct,
  adminDeleteProduct,
  adminGetBanners,
  adminCreateBanner,
  adminUpdateBanner,
  adminDeleteBanner,
  adminGetOrders,
  adminUpdateOrderStatus,
  getNotificationTemplates,
  createNotificationTemplate,
  updateNotificationTemplate,
  deleteNotificationTemplate,
  resetNotificationTemplates,
} from '../controllers/admin.controller';
import {
  updateCity,
  getCityCompanies,
  linkCompanyToCity
} from '../controllers/cities.controller';
import { createCompanyFull, getCompanyAdminDetails, createCompanyPackage, updateCompany, reviewCompanyDocument } from '../controllers/companies.controller';
import { getCompanyRequests, updateCompanyRequestStatus } from '../controllers/companyRequests.controller';
import { updatePackageByAdmin, deletePackageByAdmin, updatePackageStatusByAdmin } from '../controllers/packages.controller';
import { sendNotificationByAdmin, getAllAdminNotifications, getPushTokenStats, deleteNotification } from '../controllers/notifications.controller';
import { authenticate, authorize, idempotencyMiddleware } from '../middlewares/security.middleware';
import { requireModulePermission } from '../middlewares/permission.middleware';
import { adminSearchStoreCustomers, adminCreateStoreOrder, adminUpdateStoreOrder } from '../controllers/adminStoreOrders.controller';
import { adminCreateStoreReturn, adminGetStoreReturns } from '../controllers/storeReturns.controller';
import { adminEmailStoreInvoice, adminGetStoreInvoice } from '../controllers/storeInvoices.controller';
import { deleteBookingByAdmin, deleteStoreOrderByAdmin, deleteCompanyByAdmin, deleteCityByAdmin, deleteCompanyRequestByAdmin, deleteAuditLogByAdmin } from '../controllers/adminDeletes.controller';
import { listAdminAlerts, getAdminAlertsSummary, markAdminAlertRead, markAllAdminAlertsRead, getMyAlertPrefs, updateMyAlertPrefs, listAlertRecipients, saveAlertRecipients } from '../controllers/adminAlerts.controller';

const router = Router();

// All routes require authentication and admin/staff role
router.use(authenticate, authorize(['admin', 'super_admin', 'support', 'moderator']));

// Every admin sees the alerts of the modules it can open, so these routes filter by permission themselves
router.get('/alerts', listAdminAlerts);
router.get('/alerts/summary', getAdminAlertsSummary);
router.patch('/alerts/read-all', markAllAdminAlertsRead);
router.patch('/alerts/:id/read', markAdminAlertRead);
// Each admin's own email choices; the extra recipient addresses are owner (super admin) only
router.get('/alert-prefs', getMyAlertPrefs);
router.put('/alert-prefs', idempotencyMiddleware, updateMyAlertPrefs);
router.get('/alert-recipients', listAlertRecipients);
router.put('/alert-recipients', idempotencyMiddleware, saveAlertRecipients);

router.get('/users-lookup', requireModulePermission('admins'), lookupUserByEmail);
router.get('/users', requireModulePermission('users'), getAllUsers);
router.get('/users/:id', requireModulePermission('users'), getUserDetails);
router.post('/users', idempotencyMiddleware, requireModulePermission('users'), createUserByAdmin);
router.put('/users/:id', idempotencyMiddleware, requireModulePermission('users'), updateUserByAdmin);
router.put('/users/:id/ban', idempotencyMiddleware, requireModulePermission('users'), banUserByAdmin);
router.delete('/users/:id', idempotencyMiddleware, requireModulePermission('users'), deleteUserByAdmin);

router.get('/bookings', requireModulePermission('bookings'), getAllBookings);
router.patch('/bookings/:id/status', idempotencyMiddleware, requireModulePermission('bookings'), updateBookingStatusByAdmin);
// Receipts are approved only through the receipts module, which records who reviewed them
router.patch('/bookings/:id/receipt-review', idempotencyMiddleware, requireModulePermission('receipts'), reviewReceipt);
router.get('/receipts', requireModulePermission('receipts'), listReceipts);
router.get('/receipts/:id', requireModulePermission('receipts'), getReceipt);
router.patch('/receipts/:id/review', idempotencyMiddleware, requireModulePermission('receipts'), reviewReceipt);
router.patch('/bookings/:id/stages/:stageId', idempotencyMiddleware, requireModulePermission('bookings'), updateTripStageByAdmin);
router.get('/bookings/:id/stages', requireModulePermission('bookings'), getBookingStagesByAdmin);
router.delete('/bookings/:id', idempotencyMiddleware, requireModulePermission('bookings'), deleteBookingByAdmin);

router.get('/company-requests', requireModulePermission('companies'), getCompanyRequests);
router.patch('/company-requests/:id/status', idempotencyMiddleware, requireModulePermission('companies'), updateCompanyRequestStatus);
router.delete('/company-requests/:id', idempotencyMiddleware, requireModulePermission('companies'), deleteCompanyRequestByAdmin);
router.delete('/companies/:id', idempotencyMiddleware, requireModulePermission('companies'), deleteCompanyByAdmin);

router.get('/companies', requireModulePermission('companies'), getAllCompanies);
router.post('/companies', idempotencyMiddleware, requireModulePermission('companies'), createCompanyFull);
router.put('/companies/:id', idempotencyMiddleware, requireModulePermission('companies'), updateCompany);
router.patch('/companies/:id/owner', idempotencyMiddleware, requireModulePermission('companies'), setCompanyOwner);
router.patch('/companies/:id/suspension', idempotencyMiddleware, requireModulePermission('companies'), setCompanySuspension);
router.get('/companies/:id/details', requireModulePermission('companies'), getCompanyAdminDetails);
router.patch('/companies/:id/documents/:field', idempotencyMiddleware, requireModulePermission('companies'), reviewCompanyDocument);
router.post('/companies/:id/packages', idempotencyMiddleware, requireModulePermission('packages'), createCompanyPackage);
router.get('/packages', requireModulePermission('packages'), getAllPackagesByAdmin);
router.put('/packages/:id', idempotencyMiddleware, requireModulePermission('packages'), syncPackagePriceFromRooms, updatePackageByAdmin);
router.delete('/packages/:id', idempotencyMiddleware, requireModulePermission('packages'), deletePackageByAdmin);
router.patch('/packages/:id/status', idempotencyMiddleware, requireModulePermission('packages'), updatePackageStatusByAdmin);

router.get('/cities', getAllCities);
router.put('/cities/:id', idempotencyMiddleware, requireModulePermission('companies'), updateCity);
router.delete('/cities/:id', idempotencyMiddleware, requireModulePermission('companies'), deleteCityByAdmin);
router.get('/cities/:id/companies', requireModulePermission('companies'), getCityCompanies);
router.post('/cities/:id/link-company', idempotencyMiddleware, requireModulePermission('companies'), linkCompanyToCity);

router.get('/reviews', requireModulePermission('reviews'), getAllReviews);
router.delete('/reviews/:id', idempotencyMiddleware, requireModulePermission('reviews'), deleteReviewByAdmin);
router.patch('/reviews/:id/toggle-hide', idempotencyMiddleware, requireModulePermission('reviews'), toggleHideReviewByAdmin);

router.get('/notifications', requireModulePermission('notifications'), getAllAdminNotifications);
router.get('/notifications/push-stats', requireModulePermission('notifications'), getPushTokenStats);
router.post('/notifications', idempotencyMiddleware, requireModulePermission('notifications'), sendNotificationByAdmin);
router.delete('/notifications/:id', idempotencyMiddleware, requireModulePermission('notifications'), deleteNotification);

// Notification Templates Routes
router.get('/notification-templates', requireModulePermission('notifications'), getNotificationTemplates);
router.post('/notification-templates', idempotencyMiddleware, requireModulePermission('notifications'), createNotificationTemplate);
router.put('/notification-templates/:id', idempotencyMiddleware, requireModulePermission('notifications'), updateNotificationTemplate);
router.delete('/notification-templates/:id', idempotencyMiddleware, requireModulePermission('notifications'), deleteNotificationTemplate);
router.post('/notification-templates/reset', idempotencyMiddleware, requireModulePermission('notifications'), resetNotificationTemplates);

router.get('/audit-logs', requireModulePermission('audit_logs'), getAuditLogs);
router.delete('/audit-logs/:id', idempotencyMiddleware, requireModulePermission('audit_logs'), deleteAuditLogByAdmin);
router.get('/earnings', requireModulePermission('settings'), getPlatformEarnings);
router.get('/earnings/companies/:id', requireModulePermission('settings'), getCompanyStatement);
router.post('/earnings/companies/:id/settle', idempotencyMiddleware, requireModulePermission('settings'), settleCompanyCommission);

router.get('/settings', requireModulePermission('settings'), getSettings);
router.put('/settings', idempotencyMiddleware, requireModulePermission('settings'), updateSettings);
router.post('/settings/test-smtp', idempotencyMiddleware, requireModulePermission('settings'), testSmtpConnection);

// Store Management Routes
router.get('/store/categories', requireModulePermission('store'), adminGetCategories);
router.post('/store/categories', idempotencyMiddleware, requireModulePermission('store'), adminCreateCategory);
router.put('/store/categories/:id', idempotencyMiddleware, requireModulePermission('store'), adminUpdateCategory);
router.delete('/store/categories/:id', idempotencyMiddleware, requireModulePermission('store'), adminDeleteCategory);

router.get('/store/products', requireModulePermission('store'), adminGetProducts);
router.post('/store/products', idempotencyMiddleware, requireModulePermission('store'), adminCreateProduct);
router.put('/store/products/:id', idempotencyMiddleware, requireModulePermission('store'), adminUpdateProduct);
router.delete('/store/products/:id', idempotencyMiddleware, requireModulePermission('store'), adminDeleteProduct);

router.get('/store/banners', requireModulePermission('store'), adminGetBanners);
router.post('/store/banners', idempotencyMiddleware, requireModulePermission('store'), adminCreateBanner);
router.put('/store/banners/:id', idempotencyMiddleware, requireModulePermission('store'), adminUpdateBanner);
router.delete('/store/banners/:id', idempotencyMiddleware, requireModulePermission('store'), adminDeleteBanner);

router.get('/store/orders', requireModulePermission('store'), adminGetOrders);
router.post('/store/orders', idempotencyMiddleware, requireModulePermission('store'), adminCreateStoreOrder);
router.put('/store/orders/:id', idempotencyMiddleware, requireModulePermission('store'), adminUpdateStoreOrder);
router.get('/store/customers', requireModulePermission('store'), adminSearchStoreCustomers);
router.patch('/store/orders/:id/status', idempotencyMiddleware, requireModulePermission('store'), adminUpdateOrderStatus);
router.delete('/store/orders/:id', idempotencyMiddleware, requireModulePermission('store'), deleteStoreOrderByAdmin);
router.post('/store/orders/:id/returns', idempotencyMiddleware, requireModulePermission('store'), adminCreateStoreReturn);
router.get('/store/returns', requireModulePermission('store'), adminGetStoreReturns);
router.get('/store/orders/:id/invoice', requireModulePermission('store'), adminGetStoreInvoice);
router.post('/store/orders/:id/invoice/email', idempotencyMiddleware, requireModulePermission('store'), adminEmailStoreInvoice);

export default router;

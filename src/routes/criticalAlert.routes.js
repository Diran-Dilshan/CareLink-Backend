import express from 'express';
import {
  getCriticalAlerts,
  getCriticalAlertById,
  getAlertPatientVitalsHistory,
  acknowledgeCriticalAlert,
  updateCriticalAlertStatus,
  resolveCriticalAlert,
  addCriticalAlertNotes,
  saveInterimOrders,
  toggleInterimOrderItem,
  verifyInterimOrders,
  escalateCriticalAlert,
  getAlertRules,
  createAlertRule,
  getWebPushKey,
  subscribeWebPush,
  getCareTeamChat,
  sendCareTeamMessage,
  verifyCareTeamTask,
} from '../controllers/criticalAlert.controller.js';
import { protect, authorize } from '../middleware/auth.middleware.js';

const router = express.Router();

router.use(protect);

// Configurable alert rules (clinicians & admins)
router.get('/rules', authorize('doctor', 'nurse', 'admin'), getAlertRules);
router.post('/rules', authorize('doctor', 'admin'), createAlertRule);

// Web Push subscription management
router.get('/push/vapid-public-key', authorize('doctor', 'nurse', 'admin'), getWebPushKey);
router.post('/push/subscribe', authorize('doctor', 'nurse', 'admin'), subscribeWebPush);

// Critical Patient Alerts CRUD & Lifecycle
router.get('/', authorize('doctor', 'nurse', 'admin'), getCriticalAlerts);
router.get('/:id', authorize('doctor', 'nurse', 'admin'), getCriticalAlertById);
router.get('/:id/vitals-history', authorize('doctor', 'nurse', 'admin'), getAlertPatientVitalsHistory);
router.put('/:id/acknowledge', authorize('doctor', 'admin'), acknowledgeCriticalAlert);
router.put('/:id/status', authorize('doctor', 'nurse', 'admin'), updateCriticalAlertStatus);
router.put('/:id/resolve', authorize('doctor', 'nurse', 'admin'), resolveCriticalAlert);
router.post('/:id/notes', authorize('doctor', 'nurse', 'admin'), addCriticalAlertNotes);
router.post('/:id/interim-orders', authorize('doctor', 'admin'), saveInterimOrders);
router.put('/:id/interim-orders/verify', authorize('nurse', 'admin'), verifyInterimOrders);
router.put('/:id/interim-orders/:itemId/toggle', authorize('nurse', 'doctor', 'admin'), toggleInterimOrderItem);
router.post('/:id/escalate', authorize('nurse', 'doctor', 'admin'), escalateCriticalAlert);
router.get('/:id/chat', authorize('nurse', 'doctor', 'admin'), getCareTeamChat);
router.post('/:id/chat', authorize('nurse', 'doctor', 'admin'), sendCareTeamMessage);
router.put('/:id/chat/:messageId/verify', authorize('nurse', 'doctor', 'admin'), verifyCareTeamTask);

export default router;

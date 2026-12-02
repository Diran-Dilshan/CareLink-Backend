import express from 'express';
import {
  createMedicationReminder,
  getMedicationReminders,
  updateMedicationReminder,
  pauseMedicationReminder,
  completeMedicationReminder,
  recordMedicationTaken,
  recordMedicationNotTaken,
  markReminderNotificationsRead,
} from '../controllers/medicationReminder.controller.js';
import { protect, authorize } from '../middleware/auth.middleware.js';

const router = express.Router();

// All medication reminder routes require authentication
router.use(protect);

router.post('/', authorize('patient', 'doctor', 'admin'), createMedicationReminder);
router.get('/', authorize('patient', 'doctor', 'nurse', 'admin'), getMedicationReminders);
router.put('/notifications/mark-read', authorize('patient'), markReminderNotificationsRead);
router.put('/:id', authorize('doctor', 'patient', 'admin'), updateMedicationReminder);
router.put('/:id/pause', authorize('doctor', 'patient', 'admin'), pauseMedicationReminder);
router.put('/:id/complete', authorize('doctor', 'patient', 'admin'), completeMedicationReminder);
router.post('/:id/taken', authorize('patient'), recordMedicationTaken);
router.post('/:id/not-taken', authorize('patient'), recordMedicationNotTaken);

export default router;

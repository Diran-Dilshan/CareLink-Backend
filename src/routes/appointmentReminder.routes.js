import express from 'express';
import {
  getAppointmentReminders,
  getAppointmentReminderById,
  cancelAppointmentReminder,
  toggleAppointmentReminders,
  createCustomAppointmentReminder,
  updateAppointmentReminder,
  deleteAppointmentReminder,
  saveAppointmentRemindersBatch,
} from '../controllers/appointmentReminder.controller.js';
import { protect, authorize } from '../middleware/auth.middleware.js';

const router = express.Router();

router.use(protect);

router.get('/', authorize('patient', 'doctor', 'nurse', 'admin'), getAppointmentReminders);
router.post('/', authorize('patient', 'doctor', 'admin'), createCustomAppointmentReminder);
router.put('/appointment/:appointmentId/toggle', authorize('patient', 'doctor', 'admin'), toggleAppointmentReminders);
router.put('/appointment/:appointmentId/save', authorize('patient', 'doctor', 'admin'), saveAppointmentRemindersBatch);
router.get('/:id', authorize('patient', 'doctor', 'nurse', 'admin'), getAppointmentReminderById);
router.put('/:id', authorize('patient', 'doctor', 'admin'), updateAppointmentReminder);
router.put('/:id/cancel', authorize('patient', 'doctor', 'admin'), cancelAppointmentReminder);
router.delete('/:id', authorize('patient', 'doctor', 'admin'), deleteAppointmentReminder);

export default router;

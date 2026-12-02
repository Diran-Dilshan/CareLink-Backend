import express from 'express';
import {
  createAppointment,
  uploadAppointmentReport,
  getAppointments,
  getUpcomingAppointments,
  rescheduleAppointment,
  updateAppointmentStatus,
  writePrescription,
  updatePrescriptionStatus,
  getPrescriptions
} from '../controllers/appointment.controller.js';
import { protect, authorize } from '../middleware/auth.middleware.js';
import { uploadDocument } from '../middleware/upload.middleware.js';

const router = express.Router();

router.post('/', protect, authorize('patient'), createAppointment);
router.get('/upcoming', protect, getUpcomingAppointments);
router.post('/:id/report', protect, authorize('patient'), uploadDocument.single('report'), uploadAppointmentReport);
router.put('/:id/reschedule', protect, authorize('patient', 'doctor', 'admin'), rescheduleAppointment);
router.put('/:id/status', protect, authorize('doctor', 'admin'), updateAppointmentStatus);
router.get('/', protect, getAppointments);

router.post('/prescription', protect, authorize('doctor'), writePrescription);
router.put('/prescription/:id/status', protect, authorize('doctor', 'admin'), updatePrescriptionStatus);
router.get('/prescriptions', protect, getPrescriptions);

export default router;

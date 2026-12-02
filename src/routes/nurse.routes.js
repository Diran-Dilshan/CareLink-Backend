import express from 'express';
import {
  getNurseAdmissions,
  confirmAdmission,
  dischargePatient,
  recordVitals,
  getVitalsHistory,
  createAdmissionOrder,
} from '../controllers/nurse.controller.js';
import { protect, authorize } from '../middleware/auth.middleware.js';

const router = express.Router();

// All nurse console routes require authentication
router.use(protect);

// Ward Admissions
router.get('/admissions', authorize('nurse', 'admin'), getNurseAdmissions);
router.post('/admissions', authorize('nurse', 'admin'), createAdmissionOrder);
router.put('/admissions/:id/confirm', authorize('nurse', 'admin'), confirmAdmission);
router.put('/admissions/:id/discharge', authorize('nurse', 'admin'), dischargePatient);

// Patient Vitals / Clinical Notes (nurses & attending clinicians)
router.post('/vitals', authorize('nurse', 'doctor', 'admin'), recordVitals);
router.get('/vitals', authorize('nurse', 'doctor', 'admin'), getVitalsHistory);

export default router;

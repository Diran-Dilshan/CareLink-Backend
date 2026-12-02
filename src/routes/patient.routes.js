import express from 'express';
import {
  getPatientProfile,
  updatePatientProfile,
  getApprovedDoctors,
  toggleCareStep,
  addCareStep,
  escalateEmergencyAlert,
  getAllPatients,
  updatePatientById,
  getNurseLogs,
  acknowledgeNurseLog,
  getAvailableNurses,
  orderAdmission,
  scanPatientVitals,
} from '../controllers/patient.controller.js';
import { protect, authorize } from '../middleware/auth.middleware.js';
import { uploadCredentials } from '../middleware/upload.middleware.js';

const router = express.Router();

// Specific Patient Portal Routes (Patient Role) — must be registered before dynamic /:id routes
router.get('/profile', protect, authorize('patient'), getPatientProfile);
router.put('/profile', protect, authorize('patient'), uploadCredentials.single('profileImage'), updatePatientProfile);
router.get('/doctors', protect, getApprovedDoctors);
router.put('/care-steps/:id', protect, authorize('patient'), toggleCareStep);
router.post('/care-steps', protect, authorize('patient'), addCareStep);
router.post('/emergency-alert', protect, authorize('patient'), escalateEmergencyAlert);

// General Patient List & Directory (Doctor / Nurse / Admin)
router.get('/', protect, getAllPatients);
router.get('/nurse-logs', protect, getNurseLogs);
router.put('/nurse-logs/:logId/acknowledge', protect, acknowledgeNurseLog);
router.get('/nurses', protect, getAvailableNurses);
router.post('/admissions/order', protect, orderAdmission);
router.post('/:id/vitals/scan', protect, authorize('doctor', 'nurse', 'admin'), scanPatientVitals);
router.put('/:id', protect, updatePatientById);

export default router;

import express from 'express';
import {
  assessSymptoms,
  diagnoseSymptoms,
  assessDocument,
  getTriageHistory,
  getAllTriageHistory,
  approveTriageReport,
  overrideTriageReport,
  recommendDoctors,
  getSymptoms
} from '../controllers/triage.controller.js';
import { protect, authorize } from '../middleware/auth.middleware.js';
import { uploadDocument } from '../middleware/upload.middleware.js';

const router = express.Router();

router.post('/assess', protect, authorize('patient'), assessSymptoms);
router.post('/diagnose', protect, authorize('patient'), diagnoseSymptoms);
router.post('/assess-document', protect, authorize('patient', 'doctor', 'nurse'), uploadDocument.single('document'), assessDocument);
router.get('/history', protect, authorize('patient'), getTriageHistory);
router.get('/history/all', protect, authorize('doctor', 'nurse', 'admin'), getAllTriageHistory);
router.put('/history/:id/approve', protect, authorize('doctor', 'admin'), approveTriageReport);
router.put('/history/:id/override', protect, authorize('doctor', 'admin'), overrideTriageReport);
router.get('/recommend-doctors', protect, recommendDoctors);
router.get('/symptoms', getSymptoms);

export default router;

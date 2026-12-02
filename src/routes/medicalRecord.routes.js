import express from 'express';
import {
  getMedicalRecords,
  uploadMedicalRecord,
  getMedicalRecordById,
  streamMedicalRecordFile,
} from '../controllers/medicalRecord.controller.js';
import { protect, authorize } from '../middleware/auth.middleware.js';
import { uploadDocument } from '../middleware/upload.middleware.js';

const router = express.Router();

router.use(protect);

router.get('/', authorize('patient', 'doctor', 'nurse', 'admin'), getMedicalRecords);
router.post('/upload', authorize('patient', 'doctor', 'nurse', 'admin'), uploadDocument.single('document'), uploadMedicalRecord);
router.get('/:id', authorize('patient', 'doctor', 'nurse', 'admin'), getMedicalRecordById);
router.get('/:id/file', authorize('patient', 'doctor', 'nurse', 'admin'), streamMedicalRecordFile);

export default router;

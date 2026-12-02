import express from 'express';
import {
  getSystemStats,
  getAdmissions,
  createAdmission,
  getAllDoctors,
  approveDoctor,
  rejectDoctor,
  updateDoctor,
  deleteDoctor,
  getAllNurses,
  approveNurse,
  rejectNurse,
  getAllUsers,
  deleteUser,
  getAuditLogs
} from '../controllers/admin.controller.js';
import { protect, authorize } from '../middleware/auth.middleware.js';

const router = express.Router();

// System stats & admissions
router.get('/stats', protect, authorize('admin'), getSystemStats);
router.get('/admissions', protect, authorize('nurse', 'admin'), getAdmissions);
router.post('/admissions', protect, authorize('nurse'), createAdmission);

// Doctor verification & management
router.get('/doctors', protect, authorize('admin'), getAllDoctors);
router.put('/doctors/:id/approve', protect, authorize('admin'), approveDoctor);
router.put('/doctors/:id/reject', protect, authorize('admin'), rejectDoctor);
router.put('/doctors/:id', protect, authorize('admin'), updateDoctor);
router.delete('/doctors/:id', protect, authorize('admin'), deleteDoctor);

// Nurse verification & management
router.get('/nurses', protect, authorize('admin'), getAllNurses);
router.put('/nurses/:id/approve', protect, authorize('admin'), approveNurse);
router.put('/nurses/:id/reject', protect, authorize('admin'), rejectNurse);

// Users management
router.get('/users', protect, authorize('admin'), getAllUsers);
router.delete('/users/:id', protect, authorize('admin'), deleteUser);

// Audit logs
router.get('/audit-logs', protect, authorize('admin'), getAuditLogs);

export default router;

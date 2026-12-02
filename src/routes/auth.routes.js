import express from 'express';
import {
  registerUser,
  registerDoctor,
  registerNurse,
  loginUser,
  getUserProfile,
  updateDoctorProfile
} from '../controllers/auth.controller.js';
import { protect } from '../middleware/auth.middleware.js';
import { uploadCredentials } from '../middleware/upload.middleware.js';

const router = express.Router();

router.post('/register', registerUser);
router.post(
  '/register-doctor',
  uploadCredentials.fields([
    { name: 'nicFront', maxCount: 1 },
    { name: 'nicBack', maxCount: 1 },
    { name: 'medicalLicense', maxCount: 1 },
  ]),
  registerDoctor
);
router.post(
  '/register-nurse',
  uploadCredentials.fields([
    { name: 'nicFront', maxCount: 1 },
    { name: 'nicBack', maxCount: 1 },
    { name: 'nursingLicense', maxCount: 1 },
    { name: 'cvDocument', maxCount: 1 },
  ]),
  registerNurse
);
router.post('/login', loginUser);
router.post('/logout', (req, res) => {
  res.json({ success: true, message: 'Logged out successfully' });
});
router.get('/profile', protect, getUserProfile);
router.put('/doctor-profile', protect, uploadCredentials.single('profileImage'), updateDoctorProfile);

export default router;

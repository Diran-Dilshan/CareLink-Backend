import jwt from 'jsonwebtoken';
import { User, Patient, Doctor, Nurse } from '../models/index.js';
import { isValidPhoneNumber, normalizePhoneNumber } from '../services/sms.service.js';

const generateToken = (id) => {
  return jwt.sign({ id }, process.env.JWT_SECRET || 'carelink_jwt_secret', {
    expiresIn: '30d',
  });
};

export const registerUser = async (req, res, next) => {
  try {
    const { name, email, password, role, additionalInfo } = req.body;
    const cleanEmail = email ? email.trim().toLowerCase() : '';

    if (!cleanEmail || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required' });
    }

    const userExists = await User.findOne({ where: { email: cleanEmail } });
    if (userExists) {
      return res.status(400).json({ success: false, message: 'User already exists with this email address' });
    }

    const isPatientRegistration = role === 'patient' || !role;
    let patientInfo = { ...(additionalInfo || {}) };
    if (isPatientRegistration && patientInfo.phone) {
      if (!isValidPhoneNumber(patientInfo.phone)) {
        return res.status(400).json({
          success: false,
          message: 'Please enter a valid mobile number (e.g. 0771234567 or +94771234567) so you can receive SMS alerts.',
        });
      }
      patientInfo.phone = normalizePhoneNumber(patientInfo.phone);
    }

    const user = await User.create({
      name: name ? name.trim() : 'User',
      email: cleanEmail,
      password,
      role: role || 'patient',
    });

    // Create role-specific profiles
    if (isPatientRegistration) {
      await Patient.create({
        userId: user.id,
        ...patientInfo,
      });
    } else if (role === 'doctor') {
      await Doctor.create({
        userId: user.id,
        specialization: additionalInfo?.specialization || 'General Physician',
        licenseNumber: additionalInfo?.licenseNumber || `LIC-${Math.floor(100000 + Math.random() * 900000)}`,
        status: 'Approved',
        ...additionalInfo,
      });
    } else if (role === 'nurse') {
      await Nurse.create({
        userId: user.id,
        department: additionalInfo?.department || 'General Ward',
        licenseNumber: additionalInfo?.licenseNumber || `NUR-${Math.floor(100000 + Math.random() * 900000)}`,
        status: 'Approved',
        ...additionalInfo,
      });
    }

    res.status(201).json({
      success: true,
      token: generateToken(user.id),
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const registerDoctor = async (req, res, next) => {
  try {
    const { name, email, password, specialization, licenseNumber } = req.body;
    const cleanEmail = email ? email.trim().toLowerCase() : '';

    if (!cleanEmail || !password || !name) {
      return res.status(400).json({ success: false, message: 'Full name, email, and password are required' });
    }

    const userExists = await User.findOne({ where: { email: cleanEmail } });
    if (userExists) {
      return res.status(400).json({ success: false, message: 'An account with this email address already exists' });
    }

    const cleanLicense = (licenseNumber || '').trim();
    if (cleanLicense) {
      const licenseExists = await Doctor.findOne({ where: { licenseNumber: cleanLicense } });
      if (licenseExists) {
        return res.status(400).json({ success: false, message: 'A doctor profile with this medical license number already exists' });
      }
    }

    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const nicFrontUrl = req.files?.nicFront?.[0] ? `${baseUrl}/uploads/${req.files.nicFront[0].filename}` : null;
    const nicBackUrl = req.files?.nicBack?.[0] ? `${baseUrl}/uploads/${req.files.nicBack[0].filename}` : null;
    const licenseDocumentUrl = req.files?.medicalLicense?.[0] ? `${baseUrl}/uploads/${req.files.medicalLicense[0].filename}` : null;

    const user = await User.create({
      name: name.trim(),
      email: cleanEmail,
      password,
      role: 'doctor',
    });

    const doctor = await Doctor.create({
      userId: user.id,
      specialization: specialization || 'General Physician',
      licenseNumber: cleanLicense || `SLMC-${Math.floor(10000 + Math.random() * 90000)}`,
      status: 'Pending',
      nicFrontUrl,
      nicBackUrl,
      licenseDocumentUrl,
    });

    res.status(201).json({
      success: true,
      message: 'Doctor registration request submitted! Your account is under review by the Administrator.',
      doctorId: doctor.id,
    });
  } catch (error) {
    next(error);
  }
};

export const registerNurse = async (req, res, next) => {
  try {
    const { name, email, password, department, licenseNumber } = req.body;
    const cleanEmail = email ? email.trim().toLowerCase() : '';

    if (!cleanEmail || !password || !name) {
      return res.status(400).json({ success: false, message: 'Full name, email, and password are required' });
    }

    const userExists = await User.findOne({ where: { email: cleanEmail } });
    if (userExists) {
      return res.status(400).json({ success: false, message: 'An account with this email address already exists' });
    }

    const cleanLicense = (licenseNumber || '').trim();
    if (cleanLicense) {
      const licenseExists = await Nurse.findOne({ where: { licenseNumber: cleanLicense } });
      if (licenseExists) {
        return res.status(400).json({ success: false, message: 'A nurse profile with this license number already exists' });
      }
    }

    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const nicFrontUrl = req.files?.nicFront?.[0] ? `${baseUrl}/uploads/${req.files.nicFront[0].filename}` : null;
    const nicBackUrl = req.files?.nicBack?.[0] ? `${baseUrl}/uploads/${req.files.nicBack[0].filename}` : null;
    const licenseDocumentUrl = req.files?.nursingLicense?.[0] ? `${baseUrl}/uploads/${req.files.nursingLicense[0].filename}` : null;
    const cvDocumentUrl = req.files?.cvDocument?.[0] ? `${baseUrl}/uploads/${req.files.cvDocument[0].filename}` : null;

    const user = await User.create({
      name: name.trim(),
      email: cleanEmail,
      password,
      role: 'nurse',
    });

    const nurse = await Nurse.create({
      userId: user.id,
      department: department || 'General Ward',
      licenseNumber: cleanLicense || `NUR-${Math.floor(10000 + Math.random() * 90000)}`,
      status: 'Pending',
      nicFrontUrl,
      nicBackUrl,
      licenseDocumentUrl,
      cvDocumentUrl,
    });

    res.status(201).json({
      success: true,
      message: 'Nurse registration request submitted! Your credentials and CV are under review by Administrator.',
      nurseId: nurse.id,
    });
  } catch (error) {
    next(error);
  }
};

export const loginUser = async (req, res, next) => {
  try {
    const { email, password } = req.body;
    const cleanEmail = email ? email.trim().toLowerCase() : '';

    if (!cleanEmail || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required' });
    }

    let user = await User.findOne({ where: { email: cleanEmail } });
    if (!user && email) {
      user = await User.findOne({ where: { email: email.trim() } });
    }

    if (!user || !(await user.comparePassword(password))) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    // Role-specific verification status check
    if (user.role === 'doctor') {
      const doctor = await Doctor.findOne({ where: { userId: user.id } });
      if (doctor) {
        if (doctor.status === 'Pending') {
          return res.status(403).json({
            success: false,
            message: 'Your doctor account is currently pending verification by the Administrator. You will be able to log in once your credentials have been approved.',
          });
        }
        if (doctor.status === 'Rejected') {
          return res.status(403).json({
            success: false,
            message: `Your doctor registration was rejected by the Administrator. Reason: ${doctor.rejectionReason || 'Credentials verification failed'}`,
          });
        }
      }
    }

    if (user.role === 'nurse') {
      const nurse = await Nurse.findOne({ where: { userId: user.id } });
      if (nurse) {
        if (nurse.status === 'Pending') {
          return res.status(403).json({
            success: false,
            message: 'Your nurse account is currently pending verification by the Administrator.',
          });
        }
        if (nurse.status === 'Rejected') {
          return res.status(403).json({
            success: false,
            message: `Your nurse registration was rejected by the Administrator. Reason: ${nurse.rejectionReason || 'Credentials verification failed'}`,
          });
        }
      }
    }

    res.json({
      success: true,
      token: generateToken(user.id),
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const getUserProfile = async (req, res, next) => {
  try {
    const user = await User.findByPk(req.user.id, {
      attributes: { exclude: ['password'] },
      include: [
        { model: Patient, required: false },
        { model: Doctor, required: false },
        { model: Nurse, required: false },
      ],
    });

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    res.json({
      success: true,
      user,
    });
  } catch (error) {
    next(error);
  }
};

export const updateDoctorProfile = async (req, res, next) => {
  try {
    const { name, specialization, licenseNumber, phone, availability, profileImageUrl, removeProfileImage } = req.body;

    if (name) {
      await User.update({ name: name.trim() }, { where: { id: req.user.id } });
    }

    const doctor = await Doctor.findOne({ where: { userId: req.user.id } });
    if (doctor) {
      if (specialization) doctor.specialization = specialization;
      if (licenseNumber) doctor.licenseNumber = licenseNumber.trim();
      if (phone !== undefined) doctor.phone = phone;
      if (availability !== undefined) doctor.availability = availability;
      if (req.file) {
        const baseUrl = `${req.protocol}://${req.get('host')}`;
        doctor.profileImageUrl = `${baseUrl}/uploads/${req.file.filename}`;
      } else if (removeProfileImage === 'true' || removeProfileImage === true) {
        doctor.profileImageUrl = null;
      } else if (profileImageUrl !== undefined) {
        doctor.profileImageUrl = profileImageUrl || null;
      }
      await doctor.save();
    }

    const updatedUser = await User.findByPk(req.user.id, {
      attributes: { exclude: ['password'] },
      include: [
        { model: Patient, required: false },
        { model: Doctor, required: false },
        { model: Nurse, required: false },
      ],
    });

    res.json({
      success: true,
      message: 'Doctor profile updated successfully',
      user: updatedUser,
    });
  } catch (error) {
    next(error);
  }
};

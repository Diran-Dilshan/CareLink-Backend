import http from 'node:http';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import bcrypt from 'bcryptjs';
import { sequelize } from './models/index.js';
import { clearDnsCache } from './config/database.js';
import authRoutes from './routes/auth.routes.js';
import triageRoutes from './routes/triage.routes.js';
import appointmentRoutes from './routes/appointment.routes.js';
import adminRoutes from './routes/admin.routes.js';
import nurseRoutes from './routes/nurse.routes.js';
import patientRoutes from './routes/patient.routes.js';
import medicationReminderRoutes from './routes/medicationReminder.routes.js';
import appointmentReminderRoutes from './routes/appointmentReminder.routes.js';
import medicalRecordRoutes from './routes/medicalRecord.routes.js';
import criticalAlertRoutes from './routes/criticalAlert.routes.js';
import { startMedicationReminderScheduler } from './services/medicationReminder.service.js';
import { startAppointmentReminderScheduler } from './services/appointmentReminder.service.js';
import { initRealtimeServer } from './services/realtime.service.js';
import { startCriticalAlertMonitor } from './services/criticalAlert.service.js';
import { errorHandler } from './middleware/error.middleware.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// Enable Cross-Origin Resource Sharing
const clientUrl = process.env.CLIENT_URL || 'http://localhost:5173';
app.use(cors({
  origin: [clientUrl, 'http://localhost:5173'],
  credentials: true,
}));

// Parse incoming request JSON bodies
app.use(express.json());

// Serve uploaded credential documents statically
app.use('/uploads', express.static(path.join(process.cwd(), 'uploads')));

// Base Health Check route
app.get('/api/health', (req, res) => {
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    service: 'CareLink Backend API'
  });
});

// Register routes
app.use('/api/auth', authRoutes);
app.use('/api/triage', triageRoutes);
app.use('/api/appointments', appointmentRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/nurse', nurseRoutes);
app.use('/api/patients', patientRoutes);
app.use('/api/medication-reminders', medicationReminderRoutes);
app.use('/api/appointment-reminders', appointmentReminderRoutes);
app.use('/api/medical-records', medicalRecordRoutes);
app.use('/api/critical-alerts', criticalAlertRoutes);

// Global Error Handler
app.use(errorHandler);

// Database Sync and Server Bootstrap
const isTransientDbError = (err) => {
  const code = err?.original?.code || err?.parent?.code || err?.code || '';
  const name = err?.name || '';
  const msg = err?.message || '';
  return (
    ['ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH'].includes(code) ||
    /HostNotFoundError|ConnectionError|ConnectionTimedOutError|ConnectionRefusedError/i.test(name) ||
    /ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET/i.test(msg)
  );
};

const syncDatabaseWithRetry = async (maxAttempts = 5) => {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await sequelize.sync({ force: false });
      return;
    } catch (err) {
      lastError = err;
      if (!isTransientDbError(err) || attempt === maxAttempts) {
        throw err;
      }
      clearDnsCache();
      const delayMs = attempt * 2000;
      console.warn(
        `Database connection attempt ${attempt}/${maxAttempts} failed (${err?.original?.code || err?.name || err?.message}). Retrying in ${delayMs / 1000}s...`
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
};

const startServer = async () => {
  try {
    // Sync database (creates tables if they don't exist, retrying transient DNS/network hiccups)
    await syncDatabaseWithRetry(5);
    console.log(`Database synced successfully (${sequelize.getDialect()}).`);

    // Ensure all extended columns exist across tables
    try {
      await sequelize.query(`
        ALTER TABLE "Patients" ADD COLUMN IF NOT EXISTS "wellbeingStatus" VARCHAR(255) DEFAULT 'Stable';
        ALTER TABLE "Patients" ADD COLUMN IF NOT EXISTS "activeAlertsCount" INTEGER DEFAULT 0;
        ALTER TABLE "Patients" ADD COLUMN IF NOT EXISTS "healthSummary" TEXT;
        ALTER TABLE "Patients" ADD COLUMN IF NOT EXISTS "diagnosis" VARCHAR(255);
        ALTER TABLE "Patients" ADD COLUMN IF NOT EXISTS "room" VARCHAR(255);
        ALTER TABLE "Patients" ADD COLUMN IF NOT EXISTS "medicationAdherence" INTEGER DEFAULT 96;
        ALTER TABLE "Patients" ADD COLUMN IF NOT EXISTS "allergies" VARCHAR(255) DEFAULT 'None';
        ALTER TABLE "Patients" ADD COLUMN IF NOT EXISTS "warnings" VARCHAR(255) DEFAULT 'None';
        ALTER TABLE "Patients" ADD COLUMN IF NOT EXISTS "status" VARCHAR(255) DEFAULT 'Active';
        ALTER TABLE "Patients" ADD COLUMN IF NOT EXISTS "alertDetail" VARCHAR(255);

        ALTER TABLE "Patients" ALTER COLUMN "room" SET DEFAULT 'Outpatient';
        ALTER TABLE "Patients" ALTER COLUMN "diagnosis" SET DEFAULT 'Pending Assessment';
        ALTER TABLE "Patients" ALTER COLUMN "warnings" SET DEFAULT 'None';
        ALTER TABLE "Patients" ALTER COLUMN "allergies" SET DEFAULT 'None';

        UPDATE "Patients" SET "room" = 'Outpatient' WHERE "room" = 'Ward 3A - Bed 4' OR "room" IS NULL;
        UPDATE "Patients" SET "warnings" = 'None' WHERE "warnings" = 'High Risk for Acute Kidney Injury' OR "warnings" IS NULL;
        UPDATE "Patients" SET "diagnosis" = 'Pending Assessment' WHERE "diagnosis" = 'Chronic Hypertension & CKD Stage 3' OR "diagnosis" IS NULL;
        UPDATE "Patients" SET "allergies" = 'None' WHERE "allergies" = 'Penicillin, Sulfa drugs' OR "allergies" IS NULL;

        ALTER TABLE "Symptoms" ADD COLUMN IF NOT EXISTS "predictedDisease" VARCHAR(255);
        ALTER TABLE "Symptoms" ADD COLUMN IF NOT EXISTS "urgencyLevel" VARCHAR(255) DEFAULT 'doctor_recommended';
        ALTER TABLE "Symptoms" ADD COLUMN IF NOT EXISTS "specialistType" VARCHAR(255);
        ALTER TABLE "Symptoms" ADD COLUMN IF NOT EXISTS "confidence" FLOAT;
        ALTER TABLE "Symptoms" ADD COLUMN IF NOT EXISTS "isEmergency" BOOLEAN DEFAULT false;
        ALTER TABLE "Symptoms" ADD COLUMN IF NOT EXISTS "verifiedStatus" VARCHAR(255) DEFAULT 'Pending Doctor Review';
        ALTER TABLE "Symptoms" ADD COLUMN IF NOT EXISTS "verifiedBy" VARCHAR(255);
        ALTER TABLE "Symptoms" ADD COLUMN IF NOT EXISTS "documentUrl" VARCHAR(255);
        ALTER TABLE "Symptoms" ADD COLUMN IF NOT EXISTS "documentName" VARCHAR(255);
        ALTER TABLE "Symptoms" ADD COLUMN IF NOT EXISTS "matchedSymptoms" JSON;

        ALTER TABLE "Appointments" ADD COLUMN IF NOT EXISTS "reportUrl" VARCHAR(255);
        ALTER TABLE "Appointments" ADD COLUMN IF NOT EXISTS "predictedDisease" VARCHAR(255);
        ALTER TABLE "Appointments" ADD COLUMN IF NOT EXISTS "specialistType" VARCHAR(255);
        ALTER TABLE "Appointments" ADD COLUMN IF NOT EXISTS "triageId" UUID;

        ALTER TABLE "Doctors" ADD COLUMN IF NOT EXISTS "nicFrontUrl" TEXT;
        ALTER TABLE "Doctors" ADD COLUMN IF NOT EXISTS "nicBackUrl" TEXT;
        ALTER TABLE "Doctors" ADD COLUMN IF NOT EXISTS "licenseDocumentUrl" TEXT;
        ALTER TABLE "Doctors" ADD COLUMN IF NOT EXISTS "rejectionReason" TEXT;
        ALTER TABLE "Doctors" ADD COLUMN IF NOT EXISTS "phone" VARCHAR(255);
        ALTER TABLE "Doctors" ADD COLUMN IF NOT EXISTS "availability" TEXT;
        ALTER TABLE "Doctors" ADD COLUMN IF NOT EXISTS "profileImageUrl" TEXT;
        ALTER TABLE "Patients" ADD COLUMN IF NOT EXISTS "profileImageUrl" TEXT;

        ALTER TABLE "Nurses" ADD COLUMN IF NOT EXISTS "nicFrontUrl" TEXT;
        ALTER TABLE "Nurses" ADD COLUMN IF NOT EXISTS "nicBackUrl" TEXT;
        ALTER TABLE "Nurses" ADD COLUMN IF NOT EXISTS "licenseDocumentUrl" TEXT;
        ALTER TABLE "Nurses" ADD COLUMN IF NOT EXISTS "cvDocumentUrl" TEXT;
        ALTER TABLE "Nurses" ADD COLUMN IF NOT EXISTS "rejectionReason" TEXT;
        ALTER TABLE "Nurses" ADD COLUMN IF NOT EXISTS "phone" VARCHAR(255);

        ALTER TABLE "CareTeamMessages" ADD COLUMN IF NOT EXISTS "requiresAction" BOOLEAN DEFAULT false;
        ALTER TABLE "CareTeamMessages" ADD COLUMN IF NOT EXISTS "taskText" VARCHAR(255);
        ALTER TABLE "CareTeamMessages" ADD COLUMN IF NOT EXISTS "taskStatus" VARCHAR(32);
        ALTER TABLE "CareTeamMessages" ADD COLUMN IF NOT EXISTS "verifiedBy" VARCHAR(255);
        ALTER TABLE "CareTeamMessages" ADD COLUMN IF NOT EXISTS "verifiedAt" TIMESTAMP WITH TIME ZONE;

        ALTER TABLE "CareSteps" ADD COLUMN IF NOT EXISTS "category" VARCHAR(255) DEFAULT 'Routine';

        ALTER TABLE "HealthUpdates" ADD COLUMN IF NOT EXISTS "dotColor" VARCHAR(255) DEFAULT '#10b981';
        ALTER TABLE "HealthUpdates" ADD COLUMN IF NOT EXISTS "time" VARCHAR(255) DEFAULT 'Just now';
        ALTER TABLE "HealthUpdates" ADD COLUMN IF NOT EXISTS "title" VARCHAR(255);
        ALTER TABLE "HealthUpdates" ADD COLUMN IF NOT EXISTS "detail" TEXT;
        ALTER TABLE "HealthUpdates" ADD COLUMN IF NOT EXISTS "category" VARCHAR(255) DEFAULT 'General';
        ALTER TABLE "HealthUpdates" ADD COLUMN IF NOT EXISTS "isRead" BOOLEAN DEFAULT false;

        ALTER TABLE "Prescriptions" ADD COLUMN IF NOT EXISTS "dosage" VARCHAR(255);
        ALTER TABLE "Prescriptions" ADD COLUMN IF NOT EXISTS "frequency" VARCHAR(255);
        ALTER TABLE "Prescriptions" ADD COLUMN IF NOT EXISTS "reminderTimes" JSON;
        ALTER TABLE "Prescriptions" ADD COLUMN IF NOT EXISTS "startDate" DATE;
        ALTER TABLE "Prescriptions" ADD COLUMN IF NOT EXISTS "endDate" DATE;
        ALTER TABLE "Prescriptions" ADD COLUMN IF NOT EXISTS "timezone" VARCHAR(255) DEFAULT 'Asia/Colombo';

        ALTER TABLE "NurseLogs" ADD COLUMN IF NOT EXISTS "admissionId" VARCHAR(255);
        ALTER TABLE "NurseLogs" ADD COLUMN IF NOT EXISTS "nurseId" UUID;
        ALTER TABLE "NurseLogs" ADD COLUMN IF NOT EXISTS "bloodPressure" VARCHAR(255);
        ALTER TABLE "NurseLogs" ADD COLUMN IF NOT EXISTS "heartRate" FLOAT;
        ALTER TABLE "NurseLogs" ADD COLUMN IF NOT EXISTS "respiratoryRate" FLOAT;
        ALTER TABLE "NurseLogs" ADD COLUMN IF NOT EXISTS "temperature" FLOAT;
        ALTER TABLE "NurseLogs" ADD COLUMN IF NOT EXISTS "spO2" FLOAT;
        ALTER TABLE "NurseLogs" ADD COLUMN IF NOT EXISTS "escalationLevel" VARCHAR(255) DEFAULT 'Normal';
        ALTER TABLE "NurseLogs" ADD COLUMN IF NOT EXISTS "reviewedBy" VARCHAR(255);
        ALTER TABLE "NurseLogs" ADD COLUMN IF NOT EXISTS "reviewedAt" TIMESTAMPTZ;
        ALTER TABLE "NurseLogs" ADD COLUMN IF NOT EXISTS "clinicalAction" TEXT;

        ALTER TABLE "CriticalAlerts" ADD COLUMN IF NOT EXISTS "interimOrders" JSON;

        ALTER TABLE "AppointmentReminders" ADD COLUMN IF NOT EXISTS "customLabel" VARCHAR(255);
        ALTER TABLE "AppointmentReminders" ADD COLUMN IF NOT EXISTS "isCustomTime" BOOLEAN DEFAULT false;
      `);
      console.log('CareLink extended schema validated.');
    } catch (schemaErr) {
      console.warn('Schema extension notice:', schemaErr.message);
    }

    // Ensure PostgreSQL enum_Appointments_status includes Pending, Approved, Attended, Not Attended, Missed
    if (sequelize.getDialect() === 'postgres') {
      for (const enumVal of ['Pending', 'Approved', 'Attended', 'Not Attended', 'Missed']) {
        try {
          await sequelize.query(`ALTER TYPE "enum_Appointments_status" ADD VALUE IF NOT EXISTS '${enumVal}';`);
        } catch (enumErr) {
          console.warn(`Enum sync notice (${enumVal}):`, enumErr.message);
        }
      }
      try {
        await sequelize.query(`ALTER TYPE "enum_CriticalAlerts_severity" ADD VALUE IF NOT EXISTS 'Warning';`);
      } catch (sevErr) {
        console.warn('Severity enum sync notice:', sevErr.message);
      }
      for (const remTypeVal of ['30_MINUTES', 'CUSTOM']) {
        try {
          await sequelize.query(`ALTER TYPE "enum_AppointmentReminders_reminderType" ADD VALUE IF NOT EXISTS '${remTypeVal}';`);
        } catch (remEnumErr) {
          console.warn(`AppointmentReminder enum sync notice (${remTypeVal}):`, remEnumErr.message);
        }
      }
    }

    // Clean up any stale or previous mistaken test registrations
    try {
      await sequelize.query(`
        DELETE FROM "Users" WHERE email IN ('nurse1123@gmail.com') OR email LIKE 'test.nurse.%' OR email LIKE 'test.doc.%';
      `);
      console.log('Cleaned up previous test registrations.');
    } catch (cleanErr) {
      console.warn('Cleanup notice:', cleanErr.message);
    }

    // Ensure the default Nurse account (from Report Figure 13 & 16) is setup and Approved
    try {
      const [nurseUsers] = await sequelize.query(`SELECT id FROM "Users" WHERE email = 'nurse@carelink.com';`);
      const salt = await bcrypt.genSalt(10);
      const hashedPassword = await bcrypt.hash('password123', salt);

      let nurseUserId;
      if (nurseUsers.length === 0) {
        const [inserted] = await sequelize.query(`
          INSERT INTO "Users" (id, name, email, password, role, "createdAt", "updatedAt")
          VALUES (gen_random_uuid(), 'Nurse Sithumi', 'nurse@carelink.com', '${hashedPassword}', 'nurse', NOW(), NOW())
          RETURNING id;
        `);
        nurseUserId = inserted[0].id;
      } else {
        nurseUserId = nurseUsers[0].id;
        await sequelize.query(`
          UPDATE "Users" 
          SET role = 'nurse', name = 'Nurse Sithumi', password = '${hashedPassword}', "updatedAt" = NOW()
          WHERE id = '${nurseUserId}';
        `);
      }

      // Check Nurse profile
      const [nurseProfiles] = await sequelize.query(`SELECT id FROM "Nurses" WHERE "userId" = '${nurseUserId}';`);
      if (nurseProfiles.length === 0) {
        await sequelize.query(`
          INSERT INTO "Nurses" (id, "userId", department, "licenseNumber", status, "createdAt", "updatedAt")
          VALUES (gen_random_uuid(), '${nurseUserId}', 'Surgical Unit', 'SLNC-0000', 'Approved', NOW(), NOW());
        `);
      } else {
        await sequelize.query(`
          UPDATE "Nurses" 
          SET department = 'Surgical Unit', "licenseNumber" = 'SLNC-0000', status = 'Approved', "updatedAt" = NOW()
          WHERE "userId" = '${nurseUserId}';
        `);
      }

      // Ensure default admin account exists
      await sequelize.query(`
        INSERT INTO "Users" (id, name, email, password, role, "createdAt", "updatedAt")
        VALUES (gen_random_uuid(), 'System Administrator', 'admin@carelink.com', '${hashedPassword}', 'admin', NOW(), NOW())
        ON CONFLICT (email) DO NOTHING;
      `);
      console.log('Nurse account verified: nurse@carelink.com (role: nurse, status: Approved).');
    } catch (nurseErr) {
      console.warn('Nurse sync notice:', nurseErr.message);
    }

    const httpServer = http.createServer(app);
    initRealtimeServer(httpServer, [clientUrl, 'http://localhost:5173']);

    httpServer.listen(PORT, () => {
      console.log(`CareLink backend server (Express + Socket.IO) running in ${process.env.NODE_ENV || 'development'} mode on port ${PORT}`);
      startMedicationReminderScheduler();
      startAppointmentReminderScheduler();
      startCriticalAlertMonitor();
    });
  } catch (error) {
    console.error('Failed to start CareLink server:', error);
    process.exit(1);
  }
};

startServer();

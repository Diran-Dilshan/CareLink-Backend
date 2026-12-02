import sequelize from '../config/database.js';
import User from './user.model.js';
import Patient from './patient.model.js';
import Doctor from './doctor.model.js';
import Nurse from './nurse.model.js';
import Symptom from './symptom.model.js';
import Appointment from './appointment.model.js';
import Prescription from './prescription.model.js';
import CareStep from './careStep.model.js';
import HealthUpdate from './healthUpdate.model.js';
import NurseLog from './nurseLog.model.js';
import MedicationReminder from './medicationReminder.model.js';
import ReminderLog from './reminderLog.model.js';
import AppointmentReminder from './appointmentReminder.model.js';
import MedicalDocument from './medicalDocument.model.js';
import AlertRule from './alertRule.model.js';
import CriticalAlert from './criticalAlert.model.js';
import NotificationDelivery from './notificationDelivery.model.js';
import PushSubscription from './pushSubscription.model.js';
import CareTeamMessage from './careTeamMessage.model.js';
import WardAdmission from './wardAdmission.model.js';

// User & Patient relationships
User.hasOne(Patient, { foreignKey: 'userId', onDelete: 'CASCADE' });
Patient.belongsTo(User, { foreignKey: 'userId' });

// User & Doctor relationships
User.hasOne(Doctor, { foreignKey: 'userId', onDelete: 'CASCADE' });
Doctor.belongsTo(User, { foreignKey: 'userId' });

// User & Nurse relationships
User.hasOne(Nurse, { foreignKey: 'userId', onDelete: 'CASCADE' });
Nurse.belongsTo(User, { foreignKey: 'userId' });

// Patient & Symptom relationships
Patient.hasMany(Symptom, { foreignKey: 'patientId', onDelete: 'CASCADE' });
Symptom.belongsTo(Patient, { foreignKey: 'patientId' });

// Patient & Appointment relationships
Patient.hasMany(Appointment, { foreignKey: 'patientId', onDelete: 'CASCADE' });
Appointment.belongsTo(Patient, { foreignKey: 'patientId' });

// Doctor & Appointment relationships
Doctor.hasMany(Appointment, { foreignKey: 'doctorId', onDelete: 'CASCADE' });
Appointment.belongsTo(Doctor, { foreignKey: 'doctorId' });

// Appointment & Prescription relationships
Appointment.hasOne(Prescription, { foreignKey: 'appointmentId', onDelete: 'CASCADE' });
Prescription.belongsTo(Appointment, { foreignKey: 'appointmentId' });

// Patient & Prescription relationships
Patient.hasMany(Prescription, { foreignKey: 'patientId', onDelete: 'CASCADE' });
Prescription.belongsTo(Patient, { foreignKey: 'patientId' });

// Doctor & Prescription relationships
Doctor.hasMany(Prescription, { foreignKey: 'doctorId', onDelete: 'CASCADE' });
Prescription.belongsTo(Doctor, { foreignKey: 'doctorId' });

// Patient & CareStep relationships
Patient.hasMany(CareStep, { foreignKey: 'patientId', onDelete: 'CASCADE' });
CareStep.belongsTo(Patient, { foreignKey: 'patientId' });

// Patient & HealthUpdate relationships
Patient.hasMany(HealthUpdate, { foreignKey: 'patientId', onDelete: 'CASCADE' });
HealthUpdate.belongsTo(Patient, { foreignKey: 'patientId' });

// MedicationReminder & ReminderLog relationships
Patient.hasMany(MedicationReminder, { foreignKey: 'patientId', onDelete: 'CASCADE' });
MedicationReminder.belongsTo(Patient, { foreignKey: 'patientId' });

Prescription.hasMany(MedicationReminder, { foreignKey: 'prescriptionId', onDelete: 'CASCADE' });
MedicationReminder.belongsTo(Prescription, { foreignKey: 'prescriptionId' });

MedicationReminder.hasMany(ReminderLog, { foreignKey: 'reminderId', onDelete: 'CASCADE' });
ReminderLog.belongsTo(MedicationReminder, { foreignKey: 'reminderId' });

Patient.hasMany(ReminderLog, { foreignKey: 'patientId', onDelete: 'CASCADE' });
ReminderLog.belongsTo(Patient, { foreignKey: 'patientId' });

// Appointment & AppointmentReminder relationships
Appointment.hasMany(AppointmentReminder, { foreignKey: 'appointmentId', onDelete: 'CASCADE' });
AppointmentReminder.belongsTo(Appointment, { foreignKey: 'appointmentId' });

Patient.hasMany(AppointmentReminder, { foreignKey: 'patientId', onDelete: 'CASCADE' });
AppointmentReminder.belongsTo(Patient, { foreignKey: 'patientId' });

// Patient & MedicalDocument relationships
Patient.hasMany(MedicalDocument, { foreignKey: 'patientId', onDelete: 'CASCADE' });
MedicalDocument.belongsTo(Patient, { foreignKey: 'patientId' });

// CriticalAlert, NurseLog, Doctor, Nurse & NotificationDelivery relationships
Patient.hasMany(NurseLog, { foreignKey: 'patientId', onDelete: 'CASCADE' });
NurseLog.belongsTo(Patient, { foreignKey: 'patientId' });

Patient.hasMany(CriticalAlert, { foreignKey: 'patientId', onDelete: 'CASCADE' });
CriticalAlert.belongsTo(Patient, { foreignKey: 'patientId' });

Doctor.hasMany(CriticalAlert, { foreignKey: 'assignedDoctorId', onDelete: 'SET NULL' });
CriticalAlert.belongsTo(Doctor, { foreignKey: 'assignedDoctorId' });

Nurse.hasMany(CriticalAlert, { foreignKey: 'assignedNurseId', onDelete: 'SET NULL' });
CriticalAlert.belongsTo(Nurse, { foreignKey: 'assignedNurseId' });

NurseLog.hasMany(CriticalAlert, { foreignKey: 'vitalLogId', onDelete: 'SET NULL' });
CriticalAlert.belongsTo(NurseLog, { foreignKey: 'vitalLogId' });

CriticalAlert.hasMany(NotificationDelivery, { foreignKey: 'alertId', onDelete: 'CASCADE' });
NotificationDelivery.belongsTo(CriticalAlert, { foreignKey: 'alertId' });

User.hasMany(NotificationDelivery, { foreignKey: 'recipientUserId', onDelete: 'CASCADE' });
NotificationDelivery.belongsTo(User, { foreignKey: 'recipientUserId' });

User.hasMany(PushSubscription, { foreignKey: 'userId', onDelete: 'CASCADE' });
PushSubscription.belongsTo(User, { foreignKey: 'userId' });

CriticalAlert.hasMany(CareTeamMessage, { foreignKey: 'alertId', onDelete: 'CASCADE' });
CareTeamMessage.belongsTo(CriticalAlert, { foreignKey: 'alertId' });

Doctor.hasMany(CareTeamMessage, { foreignKey: 'doctorId', onDelete: 'CASCADE' });
CareTeamMessage.belongsTo(Doctor, { foreignKey: 'doctorId' });

// Patient, Doctor, Nurse & WardAdmission relationships
Patient.hasMany(WardAdmission, { foreignKey: 'patientId', onDelete: 'CASCADE' });
WardAdmission.belongsTo(Patient, { foreignKey: 'patientId' });

Doctor.hasMany(WardAdmission, { foreignKey: 'doctorId', onDelete: 'SET NULL' });
WardAdmission.belongsTo(Doctor, { foreignKey: 'doctorId' });

Nurse.hasMany(WardAdmission, { foreignKey: 'nurseId', onDelete: 'SET NULL' });
WardAdmission.belongsTo(Nurse, { foreignKey: 'nurseId' });

export {
  sequelize,
  User,
  Patient,
  Doctor,
  Nurse,
  Symptom,
  Appointment,
  Prescription,
  CareStep,
  HealthUpdate,
  NurseLog,
  MedicationReminder,
  ReminderLog,
  AppointmentReminder,
  MedicalDocument,
  AlertRule,
  CriticalAlert,
  NotificationDelivery,
  PushSubscription,
  CareTeamMessage,
  WardAdmission,
};

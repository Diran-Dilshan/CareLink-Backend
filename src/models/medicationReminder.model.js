import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

const MedicationReminder = sequelize.define(
  'MedicationReminder',
  {
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true,
    },
    patientId: {
      type: DataTypes.UUID,
      allowNull: false,
    },
    prescriptionId: {
      type: DataTypes.UUID,
      allowNull: true,
    },
    medicationName: {
      type: DataTypes.STRING,
      allowNull: false,
    },
    dosage: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    frequency: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    instructions: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    reminderTime: {
      type: DataTypes.TIME,
      allowNull: false,
    },
    startDate: {
      type: DataTypes.DATEONLY,
      allowNull: false,
    },
    endDate: {
      type: DataTypes.DATEONLY,
      allowNull: false,
    },
    timezone: {
      type: DataTypes.STRING,
      defaultValue: 'Asia/Colombo',
    },
    status: {
      type: DataTypes.ENUM('Active', 'Paused', 'Completed', 'Cancelled'),
      defaultValue: 'Active',
      allowNull: false,
    },
    nextReminderAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    lastSentAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    lastTakenAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    lastTakenStatus: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    retryCount: {
      type: DataTypes.INTEGER,
      defaultValue: 0,
    },
  },
  {
    tableName: 'MedicationReminders',
    indexes: [
      { fields: ['patientId'] },
      { fields: ['prescriptionId'] },
      { fields: ['status', 'nextReminderAt'] },
    ],
  }
);

export default MedicationReminder;

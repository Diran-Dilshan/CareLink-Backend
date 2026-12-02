import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

const AppointmentReminder = sequelize.define(
  'AppointmentReminder',
  {
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true,
    },
    appointmentId: {
      type: DataTypes.UUID,
      allowNull: false,
    },
    patientId: {
      type: DataTypes.UUID,
      allowNull: false,
    },
    reminderType: {
      type: DataTypes.ENUM('24_HOURS', '2_HOURS', '30_MINUTES', 'CUSTOM'),
      allowNull: false,
    },
    customLabel: {
      type: DataTypes.STRING,
      allowNull: true,
    },
    isCustomTime: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },
    scheduledAt: {
      type: DataTypes.DATE,
      allowNull: false,
    },
    status: {
      type: DataTypes.ENUM('Pending', 'Sent', 'Failed', 'Cancelled'),
      defaultValue: 'Pending',
      allowNull: false,
    },
    sentAt: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    errorMessage: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    retryCount: {
      type: DataTypes.INTEGER,
      defaultValue: 0,
    },
    inAppSent: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },
    idempotencyKey: {
      type: DataTypes.STRING,
      allowNull: false,
      unique: true,
    },
  },
  {
    tableName: 'AppointmentReminders',
    indexes: [
      { fields: ['appointmentId'] },
      { fields: ['patientId'] },
      { fields: ['status', 'scheduledAt'] },
      { unique: true, fields: ['idempotencyKey'] },
    ],
  }
);

export default AppointmentReminder;

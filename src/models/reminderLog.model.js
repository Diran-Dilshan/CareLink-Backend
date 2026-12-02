import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

const ReminderLog = sequelize.define(
  'ReminderLog',
  {
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true,
    },
    reminderId: {
      type: DataTypes.UUID,
      allowNull: false,
    },
    patientId: {
      type: DataTypes.UUID,
      allowNull: false,
    },
    notificationType: {
      type: DataTypes.STRING, // 'SMS', 'IN_APP', 'PATIENT_ACTION'
      allowNull: false,
    },
    scheduledTime: {
      type: DataTypes.DATE,
      allowNull: false,
    },
    sentTime: {
      type: DataTypes.DATE,
      allowNull: true,
    },
    deliveryStatus: {
      type: DataTypes.STRING, // 'Sent', 'Simulated', 'Failed', 'Retrying', 'Missed', 'Expired', 'Taken', 'Not Taken'
      allowNull: false,
    },
    errorDetails: {
      type: DataTypes.TEXT,
      allowNull: true,
    },
    retryAttempt: {
      type: DataTypes.INTEGER,
      defaultValue: 0,
    },
    doseKey: {
      type: DataTypes.STRING,
      allowNull: true,
    },
  },
  {
    tableName: 'ReminderLogs',
    indexes: [
      { fields: ['reminderId'] },
      { fields: ['patientId'] },
      { fields: ['doseKey', 'notificationType'] },
    ],
  }
);

export default ReminderLog;

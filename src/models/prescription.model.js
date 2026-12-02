import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

const Prescription = sequelize.define('Prescription', {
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
  doctorId: {
    type: DataTypes.UUID,
    allowNull: false,
  },
  medicines: {
    type: DataTypes.TEXT, // Text description or JSON of medicines, dosages
    allowNull: false,
  },
  dosageInstructions: {
    type: DataTypes.TEXT,
    allowNull: true,
  },
  dosage: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  frequency: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  reminderTimes: {
    type: DataTypes.JSON,
    allowNull: true,
  },
  startDate: {
    type: DataTypes.DATEONLY,
    allowNull: true,
  },
  endDate: {
    type: DataTypes.DATEONLY,
    allowNull: true,
  },
  timezone: {
    type: DataTypes.STRING,
    defaultValue: 'Asia/Colombo',
  },
  status: {
    type: DataTypes.STRING, // e.g., 'Issued', 'Dispensed', 'Completed', 'Cancelled'
    defaultValue: 'Issued',
  },
});

export default Prescription;

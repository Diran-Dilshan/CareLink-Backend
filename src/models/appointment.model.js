import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

const Appointment = sequelize.define('Appointment', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true,
  },
  patientId: {
    type: DataTypes.UUID,
    allowNull: false,
  },
  doctorId: {
    type: DataTypes.UUID,
    allowNull: false,
  },
  appointmentDate: {
    type: DataTypes.DATEONLY,
    allowNull: false,
  },
  timeSlot: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  status: {
    type: DataTypes.ENUM('Pending', 'Approved', 'Scheduled', 'Attended', 'Not Attended', 'Missed', 'Completed', 'Cancelled', 'No-Show'),
    defaultValue: 'Scheduled',
  },
  notes: {
    type: DataTypes.TEXT,
    allowNull: true,
  },
  reportUrl: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  predictedDisease: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  specialistType: {
    type: DataTypes.STRING,
    allowNull: true,
  },
  triageId: {
    type: DataTypes.UUID,
    allowNull: true,
  },
});

export default Appointment;

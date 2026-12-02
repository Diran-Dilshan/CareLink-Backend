import { DataTypes } from 'sequelize';
import sequelize from '../config/database.js';

const HealthUpdate = sequelize.define('HealthUpdate', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true,
  },
  patientId: {
    type: DataTypes.UUID,
    allowNull: false,
  },
  title: {
    type: DataTypes.STRING,
    allowNull: false,
  },
  detail: {
    type: DataTypes.TEXT,
    allowNull: false,
  },
  dotColor: {
    type: DataTypes.STRING,
    defaultValue: '#10b981',
  },
  time: {
    type: DataTypes.STRING,
    defaultValue: 'Just now',
  },
  category: {
    type: DataTypes.STRING,
    defaultValue: 'General',
  },
  isRead: {
    type: DataTypes.BOOLEAN,
    defaultValue: false,
  },
});

export default HealthUpdate;

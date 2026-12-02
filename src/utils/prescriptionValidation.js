import { normalizeTimeString } from '../services/medicationReminder.service.js';

const FREQUENCY_REQUIRED_COUNTS = {
  'once daily': 1,
  'at bedtime': 1,
  'twice daily': 2,
  'three times daily': 3,
  'four times daily': 4,
};

// Valid clinical dosage units
const VALID_MEDICAL_UNITS = new Set([
  'mg',
  'mcg',
  'ug',
  'µg',
  'g',
  'gm',
  'grams',
  'gram',
  'kg',
  'ml',
  'l',
  'iu',
  'u',
  'unit',
  'units',
  'meq',
  'mmol',
  'tablet',
  'tablets',
  'tab',
  'tabs',
  'capsule',
  'capsules',
  'cap',
  'caps',
  'drop',
  'drops',
  'puff',
  'puffs',
  'spray',
  'sprays',
  'patch',
  'patches',
  'sachet',
  'sachets',
  'suppository',
  'suppositories',
  'vial',
  'vials',
  'ampoule',
  'ampoules',
  'tsp',
  'tbsp',
  '%',
]);

/**
 * Normalize a medicine label to its base medicine type (lowercase, trimmed, stripping trailing dosage)
 * e.g. "Amoxicillin 500mg" -> "amoxicillin", "Paracetamol 250 mg" -> "paracetamol"
 */
export const normalizeMedicineType = (medLabel = '') => {
  return String(medLabel || '')
    .toLowerCase()
    .replace(/\b\d+(?:\.\d+)?\s*(?:mg|mcg|ug|µg|g|gm|grams?|kg|ml|l|iu|u|units?|meq|mmol|tablets?|tabs?|capsules?|caps?|drops?|puffs?|sprays?|patches?|sachets?|tsp|tbsp|%)(?:\/\d*[a-zA-Zµ]+)?\b/gi, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
};

/**
 * Find any numeric+unit tokens with invalid/non-medical units (e.g. "500GB", "6000GB", "10MB")
 */
const findInvalidUnitTokens = (text) => {
  if (!text) return [];
  const invalid = [];
  // Match numbers followed directly or with a space by letters/% (including compound units like mg/5ml)
  const regex = /(\d+(?:\.\d+)?)\s*([a-zA-Zµ%]+(?:\/\d*[a-zA-Zµ]+)?)/g;
  let match;
  while ((match = regex.exec(String(text))) !== null) {
    const rawUnit = match[2];
    const baseUnit = rawUnit.split('/')[0].toLowerCase();
    // Skip duration words like "5 days", "2 weeks", "3 times", "8 hours", "1st", "2nd"
    if (/^(day|days|week|weeks|month|months|hour|hours|hr|hrs|min|mins|time|times|st|nd|rd|th|x)$/i.test(baseUnit)) {
      continue;
    }
    if (!VALID_MEDICAL_UNITS.has(baseUnit)) {
      invalid.push({ token: match[0], unit: rawUnit });
    }
  }
  return invalid;
};

/**
 * Extract explicit daily frequency count mentioned in care instructions text
 */
export const detectInstructionFrequencyCount = (instructions = '') => {
  const text = String(instructions || '').toLowerCase();
  if (!text.trim()) return null;

  if (/\b(four\s+times|4\s*times|qid)\b/i.test(text)) return { count: 4, phrase: '4 times daily' };
  if (/\b(three\s+times|3\s*times|thrice|tid)\b/i.test(text)) return { count: 3, phrase: '3 times daily' };
  if (/\b(twice|two\s+times|2\s*times|bid)\b/i.test(text)) return { count: 2, phrase: 'twice daily' };
  if (/\b(once\s+daily|one\s+time\s+daily|1\s*time\s+daily|od\b|at\s+bedtime)\b/i.test(text)) {
    return { count: 1, phrase: 'once daily' };
  }
  return null;
};

/**
 * Extract explicit course duration in days from care instructions (e.g. "5-day course", "for 7 days")
 */
export const detectInstructionDurationDays = (instructions = '') => {
  const text = String(instructions || '');
  if (!text.trim()) return null;

  const match = text.match(/\b(\d+)\s*[-\s]?\s*days?\b/i);
  if (match) {
    const days = parseInt(match[1], 10);
    if (days > 0 && days <= 365) {
      return { days, phrase: match[0] };
    }
  }
  return null;
};

/**
 * Compute inclusive calendar day span between two YYYY-MM-DD dates (e.g. Nov 25 to Nov 29 = 5 days)
 */
export const computeInclusiveDays = (startDate, endDate) => {
  if (!startDate || !endDate) return null;
  const [sy, sm, sd] = String(startDate).slice(0, 10).split('-').map(Number);
  const [ey, em, ed] = String(endDate).slice(0, 10).split('-').map(Number);
  if ([sy, sm, sd, ey, em, ed].some(Number.isNaN)) return null;
  const startMs = Date.UTC(sy, sm - 1, sd);
  const endMs = Date.UTC(ey, em - 1, ed);
  return Math.round((endMs - startMs) / (24 * 60 * 60 * 1000)) + 1;
};

/**
 * Sort reminder times chronologically in ascending 24-hour order (deduplicated)
 */
export const sortReminderTimesChronologically = (times = []) => {
  const arr = Array.isArray(times)
    ? times
    : typeof times === 'string'
      ? times.split(',')
      : [];

  const normalized = arr
    .map((t) => String(t || '').trim())
    .filter(Boolean)
    .map((t) => normalizeTimeString(t).slice(0, 5));

  return [...new Set(normalized)].sort((a, b) => a.localeCompare(b));
};

/**
 * Validate a prescription payload before saving or activating MedicationReminders.
 * Returns { valid, errors, sortedReminderTimes, requiredReminderCount, inclusiveDays }
 */
export const validatePrescriptionPayload = ({
  medicines,
  dosage,
  frequency,
  reminderTimes,
  startDate,
  endDate,
  dosageInstructions,
  status,
}) => {
  const errors = [];
  const sortedReminderTimes = sortReminderTimesChronologically(reminderTimes);

  // Skip schedule strict checks if doctor is cancelling/completing an existing prescription
  const isDeactivating = status === 'Cancelled' || status === 'Completed';

  // 1. Medication name validation (including duplicate medicine type check within same prescription)
  const cleanMeds = String(medicines || '').trim();
  if (!cleanMeds || cleanMeds.length < 2) {
    errors.push('Medication name is required.');
  } else {
    const invalidMedUnits = findInvalidUnitTokens(cleanMeds);
    if (invalidMedUnits.length > 0) {
      const badList = invalidMedUnits.map((u) => `"${u.token}"`).join(', ');
      errors.push(
        `Invalid unit in medication name (${badList}). Use valid medical units such as mg, mcg, g, mL, IU, tablets, capsules, drops, or puffs.`
      );
    }

    const medEntries = cleanMeds
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const seenTypes = new Map();
    for (const entry of medEntries) {
      const baseType = normalizeMedicineType(entry) || entry.toLowerCase();
      if (seenTypes.has(baseType)) {
        errors.push(
          `Duplicate medication detected: "${entry}" is already included in this prescription. Please list each medicine type only once.`
        );
      } else {
        seenTypes.set(baseType, entry);
      }
    }
  }

  // 2. Dosage format validation
  const cleanDosage = String(dosage || '').trim();
  if (cleanDosage) {
    const invalidDosageUnits = findInvalidUnitTokens(cleanDosage);
    if (invalidDosageUnits.length > 0) {
      const badList = invalidDosageUnits.map((u) => `"${u.token}"`).join(', ');
      errors.push(
        `Invalid medication dosage format (${badList}). Use valid medical units such as mg, mcg, g, mL, IU, tablets, capsules, drops, or puffs.`
      );
    }
  }

  // Also check invalid units inside care instructions (e.g. "500GB")
  if (dosageInstructions) {
    const invalidInstrUnits = findInvalidUnitTokens(dosageInstructions);
    if (invalidInstrUnits.length > 0) {
      const badList = invalidInstrUnits.map((u) => `"${u.token}"`).join(', ');
      errors.push(
        `Invalid unit in care instructions (${badList}). Please verify the dosage unit (e.g., mg, g, mL, tablets).`
      );
    }
  }

  if (isDeactivating) {
    return {
      valid: errors.length === 0,
      errors,
      sortedReminderTimes,
      requiredReminderCount: null,
      inclusiveDays: computeInclusiveDays(startDate, endDate),
    };
  }

  // 3. Frequency vs. Reminder Times count check
  const freqKey = String(frequency || '').trim().toLowerCase();
  const requiredReminderCount = FREQUENCY_REQUIRED_COUNTS[freqKey] ?? null;

  if (sortedReminderTimes.length === 0) {
    errors.push('At least one scheduled reminder time is required.');
  } else if (requiredReminderCount !== null && sortedReminderTimes.length !== requiredReminderCount) {
    errors.push(
      `Frequency "${frequency}" requires exactly ${requiredReminderCount} reminder time${requiredReminderCount > 1 ? 's' : ''}, but ${sortedReminderTimes.length} ${sortedReminderTimes.length === 1 ? 'was' : 'were'} provided.`
    );
  }

  // 4. Frequency vs. Care Instructions conflict check
  const detectedInstrFreq = detectInstructionFrequencyCount(dosageInstructions);
  if (requiredReminderCount !== null && detectedInstrFreq && detectedInstrFreq.count !== requiredReminderCount) {
    errors.push(
      `Frequency mismatch: Frequency is set to "${frequency}" (${requiredReminderCount}x/day), but care instructions specify "${detectedInstrFreq.phrase}" (${detectedInstrFreq.count}x/day).`
    );
  }

  // 5. Treatment dates vs. Course duration check
  const inclusiveDays = computeInclusiveDays(startDate, endDate);
  if (startDate && endDate && inclusiveDays !== null) {
    if (inclusiveDays < 1) {
      errors.push('End date must be on or after the start date.');
    } else {
      const detectedDuration = detectInstructionDurationDays(dosageInstructions);
      if (detectedDuration && detectedDuration.days !== inclusiveDays) {
        const [sy, sm, sd] = String(startDate).slice(0, 10).split('-').map(Number);
        const expectedEnd = new Date(Date.UTC(sy, sm - 1, sd + detectedDuration.days - 1))
          .toISOString()
          .slice(0, 10);
        errors.push(
          `Treatment duration mismatch: ${startDate} to ${endDate} spans ${inclusiveDays} calendar days, but care instructions mention "${detectedDuration.phrase}". For a ${detectedDuration.days}-day course starting ${startDate}, set End Date to ${expectedEnd}.`
        );
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    sortedReminderTimes,
    requiredReminderCount,
    inclusiveDays,
  };
};

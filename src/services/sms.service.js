import crypto from 'node:crypto';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import dotenv from 'dotenv';

// Force IPv4 first so Cloudflare IPv6 AAAA records on smslenz.lk never cause fetch/socket timeouts on IPv4-only networks
dns.setDefaultResultOrder('ipv4first');

dotenv.config();

const publicDnsResolver = new dnsPromises.Resolver({ timeout: 2000, tries: 1 });
publicDnsResolver.setServers(['1.1.1.1', '8.8.8.8', '8.8.4.4']);

const smsDnsCache = new Map();

const resolveSmsHostIpv4 = async (hostname, forceRefresh = false) => {
  if (!hostname || net.isIP(hostname) !== 0) return hostname;

  const cached = smsDnsCache.get(hostname);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.ip;
  }

  const isPublicDomain =
    hostname.includes('.') && hostname !== 'localhost' && !hostname.endsWith('.local');

  const lookups = [
    dnsPromises.lookup(hostname, { family: 4 }).then(({ address }) => {
      if (!address) throw new Error('Empty OS IPv4 lookup');
      return address;
    }),
  ];

  // Race OS DNS against Cloudflare/Google DNS (1.1.1.1 / 8.8.8.8) so local router DNS never stalls
  if (isPublicDomain) {
    lookups.push(
      publicDnsResolver.resolve4(hostname).then((addresses) => {
        if (!addresses || addresses.length === 0) throw new Error('Empty public DNS resolve4');
        return addresses[0];
      })
    );
  }

  try {
    const ip = await Promise.any(lookups);
    smsDnsCache.set(hostname, { ip, expiresAt: Date.now() + 5 * 60 * 1000 });
    return ip;
  } catch {
    if (cached?.ip) return cached.ip;
    return hostname;
  }
};

/**
 * Send JSON POST over IPv4 HTTP/HTTPS with TLS SNI preservation and automatic retry
 */
const postJsonIpv4 = async (urlString, payload, maxAttempts = 3, extraHeaders = {}) => {
  const targetUrl = new URL(urlString);
  const isHttps = targetUrl.protocol === 'https:';
  const transport = isHttps ? https : http;
  const bodyStr = JSON.stringify(payload);
  const bodyByteLen = Buffer.byteLength(bodyStr, 'utf8');

  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    // Hostname + system CA first. Pinning straight to a resolved IP makes Cloudflare
    // return HTTP 520, so the prescription SMS is accepted by our API but never queued.
    const pinToIp = attempt > 1;
    try {
      const resolvedIp = pinToIp ? await resolveSmsHostIpv4(targetUrl.hostname, attempt > 2) : null;
      const result = await new Promise((resolve, reject) => {
        const req = transport.request(
          {
            hostname: pinToIp ? resolvedIp : targetUrl.hostname,
            port: targetUrl.port || (isHttps ? 443 : 80),
            path: `${targetUrl.pathname}${targetUrl.search}`,
            method: 'POST',
            family: 4,
            ...(isHttps
              ? pinToIp
                ? {
                  rejectUnauthorized: false,
                  ...(net.isIP(targetUrl.hostname) === 0 ? { servername: targetUrl.hostname } : {}),
                }
                : {}
              : {}),
            headers: {
              Host: targetUrl.host,
              Accept: 'application/json',
              'Content-Type': 'application/json',
              'Content-Length': bodyByteLen,
              'User-Agent': 'CareLink-Backend/1.0',
              ...extraHeaders,
            },
            timeout: 15000,
          },
          (res) => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              raw += chunk;
            });
            res.on('end', () => {
              let parsed = {};
              try {
                parsed = raw ? JSON.parse(raw) : {};
              } catch {
                parsed = { raw };
              }
              resolve({
                ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
                status: res.statusCode || 0,
                body: parsed,
              });
            });
          }
        );

        req.on('error', reject);
        req.on('timeout', () => {
          req.destroy(new Error('SMS gateway request timed out'));
        });

        req.write(bodyStr);
        req.end();
      });

      return result;
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, attempt * 800));
      }
    }
  }
  throw lastErr;
};

/**
 * Normalize a Sri Lankan or international phone number to E.164 (+947XXXXXXXX)
 */
export const normalizePhoneNumber = (rawPhone) => {
  if (!rawPhone) return null;
  // Strip whitespace, newlines, dashes, parentheses, and invisible Unicode characters
  const cleaned = String(rawPhone)
    .replace(/[\u200B-\u200D\uFEFF\u00A0]/g, '')
    .replace(/[\s\-()]/g, '')
    .trim();
  if (!cleaned) return null;

  // Handle accidental leading 0 after country code: +9407XXXXXXXX or 009407XXXXXXXX or 9407XXXXXXXX
  if (/^\+940\d{9}$/.test(cleaned)) {
    return `+94${cleaned.slice(4)}`;
  }
  if (/^00940\d{9}$/.test(cleaned)) {
    return `+94${cleaned.slice(5)}`;
  }
  if (/^940\d{9}$/.test(cleaned)) {
    return `+94${cleaned.slice(3)}`;
  }

  if (cleaned.startsWith('+')) {
    return cleaned;
  }
  if (cleaned.startsWith('00')) {
    return `+${cleaned.slice(2)}`;
  }
  // Sri Lankan local mobile format: 07XXXXXXXX (10 digits) -> +947XXXXXXXX
  if (/^0\d{9}$/.test(cleaned)) {
    return `+94${cleaned.slice(1)}`;
  }
  // 9-digit local without leading 0: 7XXXXXXXX -> +947XXXXXXXX
  if (/^7\d{8}$/.test(cleaned)) {
    return `+94${cleaned}`;
  }
  // Already prefixed with 94: 947XXXXXXXX -> +947XXXXXXXX
  if (/^94\d{9}$/.test(cleaned)) {
    return `+${cleaned}`;
  }

  return cleaned;
};

/**
 * Sanitize SMS text to single-line, pure GSM-7 ASCII (max 160 chars, 1 SMS part)
 * to avoid UCS-2 multi-part splits and carrier spam-filter 0x46 rejections.
 */
export const sanitizeSmsText = (rawText, maxLen = 160) => {
  if (!rawText) return '';
  const ascii = String(rawText)
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return ascii.slice(0, maxLen).trim();
};

/**
 * Validate that a phone number can be delivered by the SMS gateway
 * (Sri Lankan mobile +947XXXXXXXX or any international E.164 number).
 */
export const isValidPhoneNumber = (rawPhone) => {
  const normalized = normalizePhoneNumber(rawPhone);
  if (!normalized) return false;
  return /^\+94[7]\d{8}$/.test(normalized) || /^\+[1-9]\d{7,14}$/.test(normalized);
};

const maskPhoneForLog = (phone) => {
  if (!phone) return null;
  const s = String(phone);
  if (s.length <= 6) return '***';
  return `${s.slice(0, 3)}******${s.slice(-3)}`;
};

/**
 * Internal helper to dispatch any SMS via SMSlenz Gateway
 */
const dispatchSmslenzMessage = async ({ phone, recipientLabel, message: rawMessage, logTag }) => {
  const correlationId = crypto.randomUUID();
  const contact = normalizePhoneNumber(phone);
  const message = sanitizeSmsText(rawMessage, 160);
  if (!contact) {
    console.warn(`[SMSlenz ${logTag} Skipped] "${recipientLabel}" has no phone number saved on profile.`);
    return {
      sent: false,
      simulated: false,
      contact: null,
      message,
      reason: 'Patient phone number not set on profile',
    };
  }

  // ── Primary Provider: TextBee (Android SIM Gateway) ────────────────────────
  const textbeeApiKey = process.env.TEXTBEE_API_KEY;
  const textbeeDeviceId = process.env.TEXTBEE_DEVICE_ID;
  if (textbeeApiKey && textbeeDeviceId) {
    const textbeeBase = (process.env.TEXTBEE_BASE_URL || 'https://api.textbee.dev/api/v1').replace(/\/+$/, '');
    const textbeeUrl = `${textbeeBase}/gateway/send-sms`;
    const textbeePayload = {
      recipients: [contact],
      message,
      deviceId: textbeeDeviceId,
    };

    const isAsciiOnly = !/[^\x00-\x7F]/.test(message);
    const msgLen = message.length;
    const msgBytes = Buffer.byteLength(message, 'utf8');
    const segmentCount = isAsciiOnly
      ? (msgLen <= 160 ? 1 : Math.ceil(msgLen / 153))
      : (msgLen <= 70 ? 1 : Math.ceil(msgLen / 67));
    const maskedRecipient = maskPhoneForLog(contact);

    try {
      console.log(
        `[TextBee Request] ${JSON.stringify({
          correlationId,
          logTag,
          deviceId: textbeeDeviceId,
          recipients: textbeePayload.recipients,
          recipient: maskedRecipient,
          msgLen,
          msgBytes,
          isAsciiOnly,
          segmentCount,
          message,
        })}`
      );

      const response = await postJsonIpv4(textbeeUrl, textbeePayload, 3, {
        'x-api-key': textbeeApiKey,
      });

      const responseBody = response.body || {};
      const providerMessageId =
        responseBody?.data?.smsBatchId ||
        responseBody?.data?._id ||
        responseBody?.data?.id ||
        responseBody?.smsBatchId ||
        responseBody?.id ||
        null;

      console.log(
        `[TextBee Response] ${JSON.stringify({
          correlationId,
          logTag,
          recipient: maskedRecipient,
          httpStatus: response.status,
          providerMessageId,
          gatewayMessage: responseBody?.data?.message || responseBody?.message || null,
        })}`
      );

      const isFailure =
        !response.ok ||
        responseBody?.error === true ||
        responseBody?.success === false ||
        responseBody?.data?.success === false;

      if (isFailure) {
        const errReason =
          responseBody?.message ||
          responseBody?.error ||
          responseBody?.data?.message ||
          `TextBee gateway returned HTTP ${response.status}`;
        console.error(
          `[TextBee Error] ${JSON.stringify({
            correlationId,
            httpStatus: response.status,
            logTag,
            recipient: maskedRecipient,
            providerMessageId,
            reason: typeof errReason === 'string' ? errReason : JSON.stringify(errReason),
          })}`
        );
        return {
          sent: false,
          accepted: false,
          delivered: false,
          deliveryState: 'gateway_rejected',
          correlationId,
          providerMessageId,
          simulated: false,
          permanentFailure: response.status >= 400 && response.status < 500 && response.status !== 429,
          contact,
          senderId: 'TextBee',
          message,
          reason: typeof errReason === 'string' ? errReason : JSON.stringify(errReason),
          providerResponse: responseBody,
        };
      }

      console.log(
        `✅ [TextBee Queued] ${JSON.stringify({
          correlationId,
          logTag,
          recipient: maskedRecipient,
          providerMessageId,
          deliveryState: 'queued_at_gateway',
        })}`
      );
      return {
        sent: true,
        accepted: true,
        delivered: false,
        deliveryState: 'queued_at_gateway',
        correlationId,
        providerMessageId,
        simulated: false,
        contact,
        senderId: 'TextBee',
        message,
        providerResponse: responseBody,
      };
    } catch (err) {
      console.error(
        `[TextBee Network Error] ${JSON.stringify({
          correlationId,
          logTag,
          recipient: maskedRecipient,
          error: err.message,
        })}`
      );
      return {
        sent: false,
        accepted: false,
        delivered: false,
        deliveryState: 'network_error',
        correlationId,
        providerMessageId: null,
        simulated: false,
        contact,
        senderId: 'TextBee',
        message,
        reason: err.message,
      };
    }
  }

  const baseUrl = (process.env.SMSLENZ_BASE_URL || 'https://app.notify.lk/api/v1').replace(/\/+$/, '');
  const isNotifyLk = /notify\.lk/i.test(baseUrl);
  const apiUrl = process.env.SMSLENZ_API_URL || (isNotifyLk ? `${baseUrl}/send` : `${baseUrl}/send-sms`);
  const userId = process.env.SMSLENZ_USER_ID;
  const apiKey = process.env.SMSLENZ_API_KEY;
  const rawSenderId = process.env.SMSLENZ_SENDER_ID;
  const senderId = isNotifyLk
    ? !rawSenderId || rawSenderId === 'SMSlenzDEMO'
      ? 'NotifyDEMO'
      : rawSenderId
    : rawSenderId || 'SMSlenzDEMO';
  const gatewayLabel = isNotifyLk ? 'Notify.lk' : 'SMSlenz';

  if (!userId || !apiKey || apiKey === 'YOUR_NEW_API_KEY') {
    console.log(`\n📱 [${gatewayLabel} ${logTag} Preview -> ${contact} | Sender: ${senderId}]\n   ${message.replace(/\n/g, '\n   ')}\n   (Configure SMSLENZ_USER_ID & SMSLENZ_API_KEY in .env to enable live carrier SMS delivery)\n`);
    return {
      sent: false,
      simulated: true,
      contact,
      senderId,
      message,
      reason: 'SMSLENZ_USER_ID / SMSLENZ_API_KEY not configured in .env',
    };
  }

  // Notify.lk expects "to" in 947XXXXXXXX format (without leading '+'), whereas SMSlenz expects "contact"
  const notifyToNumber = contact.replace(/^\+/, '');
  const requestPayload = isNotifyLk
    ? {
      user_id: userId,
      api_key: apiKey,
      sender_id: senderId,
      to: notifyToNumber,
      message,
    }
    : {
      user_id: userId,
      api_key: apiKey,
      sender_id: senderId,
      contact,
      message,
    };

  try {
    const response = await postJsonIpv4(apiUrl, requestPayload);

    const responseBody = response.body || {};
    const isProviderFailure =
      !response.ok ||
      responseBody?.error === true ||
      responseBody?.success === false ||
      responseBody?.status === 'error' ||
      responseBody?.data?.status === 'error';

    if (isProviderFailure) {
      const errReason =
        responseBody?.message ||
        (typeof responseBody?.errors === 'string' ? responseBody.errors : responseBody?.errors?.[0]) ||
        responseBody?.data?.message ||
        `SMS gateway returned HTTP ${response.status}`;
      console.error(`[${gatewayLabel} Error ${response.status}] Failed sending ${logTag} to ${contact}:`, responseBody);
      return {
        sent: false,
        simulated: false,
        contact,
        senderId,
        message,
        reason: errReason,
        providerResponse: responseBody,
      };
    }

    console.log(`✅ [${gatewayLabel} ${logTag} Sent -> ${contact}]`);
    return {
      sent: true,
      simulated: false,
      contact,
      senderId,
      message,
      providerResponse: responseBody,
    };
  } catch (err) {
    console.error(`[${gatewayLabel} Network Error] Could not reach SMS gateway for ${contact}:`, err.message);
    return {
      sent: false,
      simulated: false,
      contact,
      senderId,
      message,
      reason: err.message,
    };
  }
};

/**
 * Convert 24h time string ("08:00", "20:00") to 12h format ("08:00 AM", "08:00 PM")
 */
export const formatSmsTime12h = (timeStr) => {
  if (!timeStr) return '';
  const trimmed = String(timeStr).trim();
  if (/AM|PM/i.test(trimmed)) return trimmed.toUpperCase();
  const [hRaw, mRaw = '00'] = trimmed.split(':');
  const h = parseInt(hRaw, 10);
  if (Number.isNaN(h)) return trimmed;
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, '0')}:${String(mRaw).slice(0, 2).padStart(2, '0')} ${period}`;
};

/**
 * Convert 24h/12h time string ("08:00", "20:00", "08:00 AM") to dot-separated 12h format ("8.00 AM", "8.00 PM")
 * so SMS bodies avoid colons (:) that can trigger carrier spam filters.
 */
export const formatSmsTimeDot = (timeStr) => {
  if (!timeStr) return '';
  const formatted12h = formatSmsTime12h(timeStr);
  const match = formatted12h.match(/^0?(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (match) {
    return `${match[1]}.${match[2]} ${match[3].toUpperCase()}`;
  }
  return formatted12h.replace(/:/g, '.');
};

/**
 * Send Prescribed Medication SMS Alert (Report Figure 18 - SMSlenz Gateway)
 * Includes Medicine name, Dosage, Frequency, Start Date to End Date, Reminder Times, and Instructions.
 */
export const sendPrescriptionSms = async ({
  phone,
  patientName,
  doctorName,
  medicines,
  dosage,
  frequency,
  startDate,
  endDate,
  reminderTimes,
  dosageInstructions,
  medicineIndex,
  totalMedicines,
  allPrescribedSummary,
}) => {
  const cleanDoc = (doctorName || 'Attending Doctor').replace(/^Dr\.?\s*/i, '').trim();
  const formattedDoctor = `Dr. ${cleanDoc}`;
  const cleanPatient = (patientName || 'Patient').trim();
  const cleanMeds = (medicines || '').trim();
  const cleanDosage = (dosage || '').trim();
  const cleanFreq = (frequency || '').trim();
  const cleanStart = startDate ? String(startDate).slice(0, 10) : '';
  const cleanEnd = endDate ? String(endDate).slice(0, 10) : '';
  const cleanInstructions = (dosageInstructions || '').trim();

  const timesArray = Array.isArray(reminderTimes)
    ? reminderTimes
    : typeof reminderTimes === 'string' && reminderTimes.trim()
      ? reminderTimes.split(',').map((t) => t.trim())
      : [];
  const formattedTimes = timesArray.map(formatSmsTime12h).filter(Boolean).join(', ');

  const timesCount = timesArray.length;
  const howManyTimesLabel =
    cleanFreq && timesCount > 0
      ? `${cleanFreq} (${timesCount} ${timesCount === 1 ? 'time' : 'times'} per day)`
      : cleanFreq
        ? cleanFreq
        : timesCount > 0
          ? `${timesCount} ${timesCount === 1 ? 'time' : 'times'} per day`
          : 'As directed';

  const firstName = cleanPatient.split(/\s+/)[0] || 'Patient';
  const medPart = [cleanMeds, cleanDosage].filter(Boolean).join(' ');
  const indexPart =
    totalMedicines && totalMedicines > 1 && medicineIndex
      ? ` (${medicineIndex} of ${totalMedicines})`
      : '';
  const timesDot = timesArray.map(formatSmsTimeDot).filter(Boolean).join(', ');
  const freqShort = cleanFreq || howManyTimesLabel;
  const schedulePart = [freqShort, timesDot ? `at ${timesDot}` : ''].filter(Boolean).join(' ');

  // Conversational single-line GSM-7 SMS (<= 160 chars, no colons/brackets/pipes/newlines) to prevent carrier 0x46 spam filtering
  let message = sanitizeSmsText(
    `Hi ${firstName}, ${formattedDoctor} prescribed ${medPart}${indexPart}${schedulePart ? ` (${schedulePart})` : ''}. Check CareLink for details.`,
    300
  );
  if (message.length > 160) {
    message = sanitizeSmsText(
      `Hi ${firstName}, ${formattedDoctor} prescribed ${medPart}${indexPart} (${freqShort}). Check CareLink for details.`,
      160
    );
  }

  return dispatchSmslenzMessage({
    phone,
    recipientLabel: cleanPatient,
    message,
    logTag: totalMedicines && totalMedicines > 1 ? `RX Alert ${medicineIndex}/${totalMedicines}` : 'RX Alert',
  });
};

/**
 * Send SMS notifications one after another for ALL prescribed medicines of a patient,
 * with each SMS containing only that individual medicine's details (Medicine 1 of N, 2 of N, ...).
 */
export const sendAllPrescribedMedicinesSms = async ({
  phone,
  patientName,
  doctorName,
  medicineItems = [],
}) => {
  if (!Array.isArray(medicineItems) || medicineItems.length === 0) {
    return {
      sent: false,
      simulated: false,
      contact: normalizePhoneNumber(phone),
      sentCount: 0,
      totalMedicines: 0,
      results: [],
      reason: 'No prescribed medicines to send',
    };
  }

  const results = [];
  for (let i = 0; i < medicineItems.length; i += 1) {
    if (i > 0) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    const item = medicineItems[i];
    const res = await sendPrescriptionSms({
      phone,
      patientName,
      doctorName: item.doctorName || doctorName,
      medicines: item.medicines || item.medicationName,
      dosage: item.dosage,
      frequency: item.frequency,
      startDate: item.startDate,
      endDate: item.endDate,
      reminderTimes: item.reminderTimes,
      dosageInstructions: item.dosageInstructions,
      medicineIndex: i + 1,
      totalMedicines: medicineItems.length,
    });
    results.push(res);
  }

  const sentCount = results.filter((r) => r.sent).length;
  const simulatedCount = results.filter((r) => r.simulated).length;
  const primary = results[results.length - 1] || results[0];

  return {
    sent: sentCount > 0,
    accepted: sentCount > 0,
    delivered: false,
    deliveryState: sentCount > 0 ? 'queued_at_gateway' : primary?.deliveryState || 'gateway_rejected',
    correlationId: primary?.correlationId || null,
    providerMessageId: primary?.providerMessageId || null,
    simulated: sentCount === 0 && simulatedCount > 0,
    contact: primary?.contact || normalizePhoneNumber(phone),
    senderId: primary?.senderId,
    sentCount,
    totalMedicines: medicineItems.length,
    message: results.map((r) => r.message).join('\n---\n'),
    reason: results.find((r) => !r.sent && r.reason)?.reason,
    providerResponse: primary?.providerResponse,
    results,
  };
};

/**
 * Send Automated Medication Reminder SMS via SMSlenz Gateway
 */
export const sendMedicationReminderSms = async ({
  phone,
  patientName,
  medicationName,
  dosage,
  scheduledTimeFormatted,
  minutesBefore = 0,
}) => {
  const cleanPatient = (patientName || 'Patient').trim();
  const firstName = cleanPatient.split(/\s+/)[0] || 'Patient';
  const medLabel = [medicationName, dosage].filter(Boolean).join(' ').trim() || 'your';
  const timeDot = scheduledTimeFormatted ? formatSmsTimeDot(scheduledTimeFormatted) : 'your scheduled time';
  const mins = Number(minutesBefore) || 0;

  // Conversational single-line GSM-7 SMS (<= 160 chars, no colons/newlines) to avoid carrier 0x46 spam filtering
  let rawMessage;
  let logTag = 'Medication Reminder';
  if (mins >= 55) {
    rawMessage = `Hi ${firstName}, reminder to take your ${medLabel} medicine in 1 hour at ${timeDot}.`;
    logTag = 'Medication Pre-Reminder (1h)';
  } else if (mins > 0) {
    rawMessage = `Hi ${firstName}, reminder to take your ${medLabel} medicine in ${mins} mins at ${timeDot}.`;
    logTag = `Medication Pre-Reminder (${mins}m)`;
  } else {
    rawMessage = `Hi ${firstName}, please take your ${medLabel} medicine at ${timeDot}.`;
  }

  const message = sanitizeSmsText(rawMessage, 160);

  return dispatchSmslenzMessage({
    phone,
    recipientLabel: cleanPatient,
    message,
    logTag,
  });
};

const formatSmsShortDate = (dateStr) => {
  if (!dateStr) return '';
  try {
    const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
    if (![y, m, d].some(Number.isNaN)) {
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      return `${months[m - 1]} ${d}`;
    }
  } catch {
    // fallback below
  }
  return String(dateStr).slice(0, 10);
};

/**
 * Send Appointment Booking Confirmation SMS via TextBee / SMSlenz Gateway
 */
export const sendAppointmentBookedSms = async ({
  phone,
  patientName,
  doctorName,
  appointmentDate,
  appointmentTime,
}) => {
  const cleanPatient = (patientName || 'Patient').trim();
  const firstName = cleanPatient.split(/\s+/)[0] || 'Patient';
  const cleanDoc = (doctorName || 'Attending Doctor').replace(/^Dr\.?\s*/i, '').trim();
  const formattedDoctor = `Dr. ${cleanDoc}`;
  const shortDate = formatSmsShortDate(appointmentDate);
  const timeDot = appointmentTime ? formatSmsTimeDot(appointmentTime) : 'scheduled time';

  const message = sanitizeSmsText(
    `Hi ${firstName}, ${formattedDoctor} will see you on ${shortDate} at ${timeDot}. Check CareLink for details.`,
    160
  );

  return dispatchSmslenzMessage({
    phone,
    recipientLabel: cleanPatient,
    message,
    logTag: 'Appointment Booked',
  });
};

/**
 * Send Automated Appointment Reminder SMS via Notify.lk / SMSlenz Gateway
 */
export const sendAppointmentReminderSms = async ({
  phone,
  patientName,
  doctorName,
  appointmentDate,
  appointmentTime,
  reminderType,
  customLabel,
}) => {
  const cleanPatient = (patientName || 'Patient').trim();
  const cleanDoc = (doctorName || 'Attending Doctor').replace(/^Dr\.?\s*/i, '').trim();
  const formattedDoctor = `Dr. ${cleanDoc}`;
  const shortDate = formatSmsShortDate(appointmentDate);

  const isHalfHour = reminderType === '30_MINUTES';
  const isCustom = reminderType === 'CUSTOM';
  const cleanCustom = customLabel ? String(customLabel).trim() : '';
  const firstName = cleanPatient.split(/\s+/)[0] || 'Patient';
  const timeDot = appointmentTime ? formatSmsTimeDot(appointmentTime) : 'scheduled time';

  const body = isHalfHour
    ? `Hi ${firstName}, ${formattedDoctor} clinic visit is in 30 mins at ${timeDot}. Check CareLink for details.`
    : isCustom && cleanCustom
      ? `Hi ${firstName}, ${formattedDoctor} clinic visit (${cleanCustom}) is on ${shortDate} at ${timeDot}. Check CareLink for details.`
      : `Hi ${firstName}, ${formattedDoctor} clinic visit is on ${shortDate} at ${timeDot}. Check CareLink for details.`;

  const message = sanitizeSmsText(body, 160);

  return dispatchSmslenzMessage({
    phone,
    recipientLabel: cleanPatient,
    message,
    logTag: isHalfHour
      ? '30-Min Appointment Reminder'
      : isCustom
        ? 'Custom Appointment Reminder'
        : 'Appointment Reminder',
  });
};

/**
 * Optional SMSlenz fallback/escalation channel for Critical Clinical Alerts.
 * Note: Does NOT expose sensitive full clinical records—only alerts the assigned clinician to check CareLink.
 */
export const sendCriticalAlertSms = async ({
  phone,
  recipientName,
  alertType,
  severity,
  ward,
}) => {
  const cleanRecipient = (recipientName || 'Clinician').trim();
  const message = sanitizeSmsText(
    `Hi ${cleanRecipient}, urgent ${alertType || 'patient'} alert${ward ? ` in ${ward}` : ''}. Please check CareLink now.`,
    160
  );

  return dispatchSmslenzMessage({
    phone,
    recipientLabel: cleanRecipient,
    message,
    logTag: 'Critical Alert Escalation',
  });
};

/**
 * Send a single raw diagnostic SMS through the exact same gateway dispatch path.
 */
export const sendTestSms = async ({ phone, message = 'hello' }) => {
  return dispatchSmslenzMessage({
    phone,
    recipientLabel: 'Diagnostic Test',
    message: String(message || 'hello').slice(0, 160),
    logTag: 'Diagnostic Test',
  });
};

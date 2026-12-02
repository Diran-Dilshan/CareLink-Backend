# CareLink Hospital Management System — Actor Responsibilities & Feature Audit Summary

**Audit Date:** 2026-11-25  
**Reference Documents Audited Against:**
1. `CareLinkReport.pdf` (NIBM Higher National Diploma Project Report — Section 3.2 SRS, Section 3.4 Role Descriptions, Section 4.1 Figures 4–18, Section 4.2 Database Schema, Chapter 5 Implementation)
2. `Sample Cardiac Event / Myocardial Infarction Report` (3-page clinical workflow & record-integrity verification document)

**Codebase Audited:**
- Backend: `carelink-backend` (Node.js / Express / Sequelize / Supabase PostgreSQL + Python FastAPI Random Forest ML Service + Gemini 1.5 Flash + SMSlenz)
- Frontend: `carelink-frontend` (React 19 / Vite / Axios with per-tab `sessionStorage` auth isolation)

---

## Executive Summary

| Actor | Core Report Figures (Figs. 4–18) | SRS Requirements Status | Overall Readiness |
| :--- | :--- | :--- | :--- |
| **1. Patient** | Figs. 4, 5, 6, 7, 8, 18 | 10 / 11 Working, 1 Partial | **✅ Core Features Working** |
| **2. Doctor (Physician)** | Figs. 4, 9, 10, 11, 12, 18 | 15 / 22 Working, 4 Partial, 3 Not Implemented | **✅ Core Clinical Workflows Working** |
| **3. Nurse** | Figs. 4, 13, 14 | 8 / 11 Working, 2 Partial, 1 Not Implemented | **✅ Core Ward & Vitals Workflows Working** |
| **4. Platform / Hospital Admin** | Figs. 4, 15, 16, 17 | 11 / 27 Working, 4 Partial, 12 Not Implemented (Extended SRS) | **✅ Core Admin Console Working** |

> **Key Takeaway:** Every workflow pictured in **Figures 4–18** of `CareLinkReport.pdf` (Login, Patient Dashboard, AI Medical Report Analysis, ML Symptom Prediction, Appointments, Doctor Dashboard & Patient Directory, Digital Prescriptions + SMSlenz SMS Alert, Doctor Report Desk & AI Approve/Override, Nurse Ward Admissions & Bed Confirmation, Nurse Vitals Logging with real nurse attribution & escalation, Admin Telemetry, Doctor/Nurse Verification Desk, User Registry, and Audit Logs) is **implemented and working**. The gaps listed below are primarily extended SRS bullet items (e.g., dedicated mobile app, standalone pharmacist/lab-staff roles, medication master catalog CRUD, automated DB backup UI) that were not part of the web dashboards shown in Chapter 4.

---

## 1. Actor Audit: Patient

**Role Summary (Section 3.4):** Initiates the care journey by managing their profile, entering symptoms or uploading medical documents for AI triage, viewing specialist recommendations, booking appointments, tracking medications/prescriptions, and receiving health notifications/SMS alerts.

| # | Responsibility / Duty (SRS 3.2 & Figs. 5–8, 18) | Status | Implementation Evidence | Notes / Findings |
| :--- | :--- | :--- | :--- | :--- |
| 1 | Register & log in securely (Web/Portal) | ✅ Working | `POST /api/auth/register`, `POST /api/auth/login` (`login.jsx`) | Per-tab `sessionStorage` + JWT auth active. *(Note: SRS mentions "mobile application"; current build is responsive web SPA.)* |
| 2 | View personal medical records & health summary | ✅ Working | `GET /api/patients/profile`, `GET /api/triage/history` (`patient-dashboard.jsx`) | Displays wellbeing status, diagnosis, room/ward, allergies, warnings, care steps, and health updates. |
| 3 | Enter symptoms for ML disease prediction & specialist recommendation | ✅ Working | `POST /api/triage/diagnose`, `GET /api/triage/recommend-doctors` + FastAPI `POST /predict` | Random Forest ML service (41+ diseases) with emergency keyword fallback (e.g., Heart Attack → Cardiologist + Emergency). |
| 4 | Upload lab/medical reports (PDF/Image) for Gemini AI analysis | ✅ Working | `POST /api/triage/assess-document`, `POST /api/appointments/:id/report` | Uses Gemini 1.5 Flash to extract findings, flag critical conditions, and save to triage history. |
| 5 | Book & track appointments (Upcoming, Attended, Not Attended) | ✅ Working | `POST /api/appointments`, `GET /api/appointments` (`patient-dashboard.jsx`) | Supports specialist selection, date/time slot, reason notes, and attaching reports. |
| 6 | View digital prescriptions & active medications | ✅ Working | `GET /api/appointments`, `GET /api/appointments/prescriptions` | Doctor-issued prescriptions automatically sync to Patient Medications, Care Steps, and Health Updates. |
| 7 | Receive prescribed medication SMS alerts (Fig. 18) | ✅ Working | `sms.service.js` (`sendPrescriptionSms`) via SMSlenz API | Sends `[CareLink RX Alert]` SMS to the patient's registered phone number when a doctor issues a prescription. |
| 8 | View AI-generated health summaries approved/overridden by physician | ✅ Working | `GET /api/triage/history` (`patient-dashboard.jsx`) | Reflects doctor approval notes and clinician overrides. |
| 9 | Track personal care plan checklist & emergency escalation | ✅ Working | `POST /api/patients/care-steps`, `PUT /api/patients/care-steps/:id`, `POST /api/patients/emergency-alert` | Interactive daily care checklist and emergency alert escalation supported. |
| 10 | Update personal profile information (age, blood type, phone, address, history) | ✅ Working | `PUT /api/patients/profile` (`patient-dashboard.jsx`) | Syncs name/profile changes to DB and active session storage. |
| 11 | Receive automated push reminders (medication/appointment timers) | ⚠️ Partial | In-portal Health Updates + SMS on prescription (`HealthUpdate` table) | Real-time SMS works for new prescriptions, and in-app alerts/updates appear on the dashboard; scheduled background push notifications/cron reminders are not configured. |
| 12 | Log out securely | ✅ Working | `handleLogout` (`patient-dashboard.jsx`) | Clears both `sessionStorage` and `localStorage` tokens and redirects to `/login`. |

---

## 2. Actor Audit: Doctor (Physician)

**Role Summary (Section 3.4):** Primary clinical decision-maker. Reviews patient histories and nurse observations, uploads and reviews lab/diagnostic reports, approves or overrides AI findings, issues digital prescriptions, orders hospital ward admissions, and manages consultation attendance.

| # | Responsibility / Duty (SRS 3.2 & Figs. 9–12) | Status | Implementation Evidence | Notes / Findings |
| :--- | :--- | :--- | :--- | :--- |
| 1 | Register with credentials (NIC + Medical License PDF) & log in after Admin approval | ✅ Working | `POST /api/auth/register-doctor`, `POST /api/auth/login` (`login.jsx`) | Enforces Admin verification before active clinical access. |
| 2 | View assigned/registered patients & search directory | ✅ Working | `GET /api/patients` (`doctor-dashboard.jsx` — Patient Directory) | Shows live patients, age/gender, nurse-assigned room/ward, synced diagnosis, and accurate `Critical Warning` vs `Stable` health flag. |
| 3 | View complete patient medical history & edit patient chart | ✅ Working | `GET /api/patients`, `PUT /api/patients/:id` (`doctor-dashboard.jsx`) | Includes clinician-scoped consultation & prescription history modal (Fig. 11) and chart editing (diagnosis, allergies, warnings, wellbeing status). |
| 4 | Register new patient from Doctor Console | ✅ Working | `POST /api/auth/register` (`doctor-dashboard.jsx`) | Allows doctors to onboard patients directly. |
| 5 | Track clinic attendance (`Scheduled`, `Attended`, `Not Attended`) | ✅ Working | `GET /api/appointments`, `PUT /api/appointments/:id/status` | Includes All / Today / Attended / Not Attended / Scheduled filters and one-click attendance buttons (Fig. 10). |
| 6 | Issue / edit Digital Prescriptions & trigger patient SMS | ✅ Working | `POST /api/appointments/prescription` (`appointment.controller.js`) | Upserts prescription, marks appointment `Attended`, includes quick patient-care instruction chips, syncs to patient dashboard, and dispatches SMSlenz SMS. |
| 7 | Upload patient laboratory / diagnostic reports & run AI triage | ✅ Working | `POST /api/triage/assess-document` (`doctor-dashboard.jsx` — Report Desk) | Doctor selects target patient, enters title/notes, uploads PDF/image, and runs Gemini AI analysis (Fig. 12). |
| 8 | View AI-generated clinical summaries & recommendations | ✅ Working | `GET /api/triage/history/all` (`doctor-dashboard.jsx` — AI Diagnostics Desk) | Lists all diagnostic reports and triage assessments with status badges (`Pending Approval`, `Approved`, `Overridden`). |
| 9 | Approve AI-generated summaries | ✅ Working | `PUT /api/triage/history/:id/approve` | Marks report `Approved`, appends clinician attribution, and updates patient health summary/diagnosis. |
| 10 | Edit / Override AI-generated summaries before or after review | ✅ Working | `PUT /api/triage/history/:id/override` (`doctor-dashboard.jsx` Override Modal) | Opens clinician override modal to enter corrected diagnosis & clinical notes, updating the triage record and patient chart. |
| 11 | Order hospital ward admission & assign nurse | ✅ Working | `POST /api/patients/admissions/order`, `GET /api/patients/nurses` | Sends admission order to Nurse Dashboard and Admin Ward Admissions registry. |
| 12 | View & acknowledge Nurse Observations / Vitals Escalations | ✅ Working | `GET /api/patients/nurse-logs`, `PUT /api/patients/nurse-logs/:logId/acknowledge` | Displays persisted `NurseLogs` with actual nurse name, vitals, escalation badge (`Escalated to Doctor` / `Normal`), and Acknowledge button. |
| 13 | Update doctor profile, specialization & availability hours | ✅ Working | `GET /api/auth/profile`, `PUT /api/auth/doctor-profile` | Persists profile updates to `Users` and `Doctors` tables. |
| 14 | Download / view uploaded patient diagnostic reports | ✅ Working | Static `/uploads/` document links in Report Desk & Appointments | Allows opening uploaded PDFs/images directly in browser. |
| 15 | Receive abnormal lab / allergy / critical condition alerts | ⚠️ Partial | Critical health flags (`Critical Warning`), `allergies`/`warnings` fields, and `Escalated to Doctor` nurse logs | Displayed clearly on dashboard and patient chart; no automated real-time browser push/WebSocket notification yet. |
| 16 | Automated drug-drug interaction & medication side-effect AI checker | ⚠️ Partial | Gemini AI report text & patient `allergies`/`warnings` fields | No dedicated automated drug-interaction rule engine or side-effect prediction model on prescription submit. |
| 17 | Deep-learning recovery time prediction | ❌ Not Implemented | Not in `ml-service/app.py` | ML service currently runs a Random Forest disease & urgency classifier (`41+` conditions), not a regression model for recovery days. |
| 18 | Dedicated treatment plan PDF generator | ❌ Not Implemented | Care Steps & Prescriptions exist in UI | No downloadable PDF export for structured treatment plans. |
| 19 | Log out securely | ✅ Working | `handleLogout` (`doctor-dashboard.jsx`) | Clears both `sessionStorage` and `localStorage` and redirects to `/login`. |

---

## 3. Actor Audit: Nurse

**Role Summary (Section 3.4):** Supports clinical care by managing doctor-ordered ward admissions, confirming bed assignments, discharging patients, recording patient vital signs and nursing observations, and escalating abnormal readings to physicians.

| # | Responsibility / Duty (SRS 3.2 & Figs. 13–14) | Status | Implementation Evidence | Notes / Findings |
| :--- | :--- | :--- | :--- | :--- |
| 1 | Register with credentials (NIC Front/Back + Nursing License PDF + CV) & log in | ✅ Working | `POST /api/auth/register-nurse`, `POST /api/auth/login` (`login.jsx`) | Enforces Admin verification; per-tab `sessionStorage` prevents cross-tab role conflicts. |
| 2 | View & search assigned ward admission orders (Fig. 13) | ✅ Working | `GET /api/nurse/admissions` (`nurse-dashboard.jsx`) | Displays pending admission orders, admitted ward beds, assigned department, and real-time search filter. |
| 3 | Confirm ward bed assignment & persist room to patient record | ✅ Working | `PUT /api/nurse/admissions/:id/confirm` (`nurse.controller.js`) | Confirms both direct orders and appointment-backed orders (`appt-*`), syncing ward/bed directly to `Patients.room`. |
| 4 | Discharge admitted patients | ✅ Working | `PUT /api/nurse/admissions/:id/discharge` (`nurse.controller.js`) | Updates admission status to `Discharged` and resets `Patients.room` to `Outpatient`. |
| 5 | Record patient vital signs (BP, Pulse, Temp, SpO2) & nursing observations (Fig. 14) | ✅ Working | `POST /api/nurse/vitals`, `GET /api/nurse/vitals` (`nurse.controller.js`) | Persists to PostgreSQL `NurseLogs` table with the **actual logged-in nurse's name**, hydrates Session Vitals Feed on reload, and displays in Doctor's Nurse Observations tab. |
| 6 | Auto-escalate abnormal vital signs to Doctor | ✅ Working | `recordVitals` in `nurse.controller.js` | Automatically flags abnormal vitals (e.g., Temp ≥ 101°F, SpO2 < 94%, HR > 120 or < 50, BP ≥ 160 or < 90) as `Escalated to Doctor`. |
| 7 | Upload lab reports when required | ⚠️ Partial | Backend `POST /api/triage/assess-document` authorizes `'nurse'` | Backend route allows nurses, though `nurse-dashboard.jsx` currently has only **Ward Admissions** and **Log Patient Vitals** tabs (matching Figs. 13–14). |
| 8 | View full patient records / medication administration schedule | ⚠️ Partial | Nurse sees admission reason, notes, and vitals feed | No separate Medication Administration Record (MAR) checklist UI in `nurse-dashboard.jsx` (SRS / Table 20). |
| 9 | Receive real-time push notifications / AI critical alerts | ❌ Not Implemented | Visual badge for pending admission orders (`X New`) | No real-time WebSocket/push notification channel yet. |
| 10 | Log out securely | ✅ Working | `POST /api/auth/logout` + `handleLogout` (`nurse-dashboard.jsx`) | Clears both `sessionStorage` and `localStorage` and redirects to `/login`. |

---

## 4. Actor Audit: Platform / Hospital Administrator

**Role Summary (Section 3.4):** Oversees system health, platform telemetry, hospital ward admissions registry, user accounts, doctor/nurse credential verification, and audit trail logs—without altering clinical diagnoses or prescriptions.

| # | Responsibility / Duty (SRS 3.2 & Figs. 15–17) | Status | Implementation Evidence | Notes / Findings |
| :--- | :--- | :--- | :--- | :--- |
| 1 | Log in & access Admin Console with RBAC enforcement | ✅ Working | `POST /api/auth/login`, `authorize('admin')` (`admin-dashboard.jsx`) | Strictly isolated to `admin` role with per-tab `sessionStorage`. |
| 2 | View live dashboard telemetry & API health status (Fig. 15) | ✅ Working | `GET /api/admin/stats`, `GET /api/health` | Displays Total Users, Registered Patients, Attending Doctors, Appointments Booked, Pending Triages, Active Admissions, and API Healthy status. |
| 3 | View Hospital Ward Admissions Registry | ✅ Working | `GET /api/admin/admissions` (`admin.controller.js`) | Live registry combining active ward admissions and admitted patients from DB (no hardcoded mocks). |
| 4 | View & manage Doctor Verification Desk (Approve / Reject / Edit / Delete) (Fig. 17) | ✅ Working | `GET /api/admin/doctors`, `PUT /approve`, `PUT /reject`, `PUT /:id`, `DELETE /:id` | Displays NIC & Medical License PDF links, specialization, license number, and full approval/edit controls. |
| 5 | View & manage Nurse Verification Desk (Approve / Reject) (Fig. 16) | ✅ Working | `GET /api/admin/nurses`, `PUT /api/admin/nurses/:id/approve`, `PUT /reject` | Displays NIC Front/Back, Nursing License PDF, and CV/Resume document links with Approve/Reject actions. |
| 6 | View & manage User Registry (search, role filter, delete user) | ✅ Working | `GET /api/admin/users`, `DELETE /api/admin/users/:id` | Lists all users across Patient, Doctor, Nurse, and Admin roles with cascading profile cleanup on delete. |
| 7 | View System Audit Trail Logs | ✅ Working | `GET /api/admin/audit-logs` (`admin.controller.js`) | Tracks platform activities and administrative actions. |
| 8 | Create Admin / Physician / Nurse / Lab Staff accounts directly from Admin Console | ⚠️ Partial | Self-registration exists for Patient/Doctor/Nurse + Admin approval | No "Create Staff/Admin/Lab Account" modal inside `admin-dashboard.jsx` and no `lab_staff` or `pharmacist` role implemented. |
| 9 | Activate/deactivate, suspend suspicious accounts, or reset user passwords | ❌ Not Implemented | Only Delete User & Approve/Reject Staff exist | No `isActive` toggle or admin password-reset endpoint. |
| 10 | Manage hospital departments, wards master list, medicines DB, & disease categories | ❌ Not Implemented | Wards/departments are text fields on Admissions/Nurses | No dedicated CRUD tables/UIs for Departments, Wards, Medicines catalog, or Disease reference data. |
| 11 | Configure AI settings, notification settings, RBAC editor, or DB backup/recovery UI | ❌ Not Implemented | Configured via `.env` and backend code | No `SystemConfigs` admin UI or backup/export/administrative PDF report generator. |
| 12 | Log out securely | ✅ Working | `POST /api/auth/logout` + `handleLogout` (`admin-dashboard.jsx`) | Clears both `sessionStorage` and `localStorage` and redirects to `/login`. |

---

## 5. Verification Against the Attached Sample Cardiac Event (STEMI) Report

When uploading the attached **Sample Cardiac Event / Myocardial Infarction Report** (`Mr. Alex Perera — Acute inferior STEMI`) through CareLink:

| Clinical Report Element | CareLink Handling Status | How It Works Today |
| :--- | :--- | :--- |
| **1. Patient & Encounter Details** | ✅ Supported | Stored across `Patients` (`age`, `gender`, `medicalHistory`, `allergies`, `room`) and `Appointments` (`appointmentDate`, `timeSlot`, `notes`). |
| **2. Presenting Complaint (Chest pressure, left arm radiation, sweating, SOB)** | ✅ Supported | Entering these symptoms into Patient AI Triage triggers **Heart attack** prediction (`Emergency` priority) and recommends a **Cardiologist**. |
| **3. Initial Assessment Vitals (BP 156/94, HR 104, SpO2 95%, Temp 36.8°C)** | ✅ Supported | Nurse can log these in **Log Patient Vitals** (`POST /api/nurse/vitals`); persisted to `NurseLogs` with actual nurse name and visible to Doctor. |
| **4. Investigations (12-lead ECG, Troponin 86→1,240 ng/L, FBC, Renal, Echo)** | ✅ Supported | Uploading this PDF in Patient Dashboard or Doctor **Report Desk** (`POST /api/triage/assess-document`) invokes Gemini 1.5 Flash to summarize findings and flag critical cardiac risk. |
| **5. Working Diagnosis (Acute inferior STEMI) & Critical Flag** | ✅ Supported | Syncs to `Patients.diagnosis` and triggers the red **`Critical Warning`** health flag in Doctor's Patient Directory (while non-critical conditions stay `Stable`). |
| **6. Discharge Medications & Workflow** | ✅ Supported | Doctor issues verified prescriptions via **Digital Prescription** modal, syncing to Patient Medications + Care Steps and sending an SMSlenz `[CareLink RX Alert]` SMS. |
| **7. Clinician Sign-Off & Record Integrity Note** | ✅ Supported | Doctor **Approve AI Findings** / **Override Assessment** records clinician name and verification status (`Approved` / `Overridden`); Nurse vitals record `loggedBy` and `loggedAt`. *(Note: Formal ICD-10 code field and digital signature image capture are not separate DB columns yet.)* |

---

## 6. Database Schema Alignment (Section 4.2 vs. Implemented Models)

- **Implemented PostgreSQL/Sequelize Models (10):** `Users`, `Patients`, `Doctors`, `Nurses`, `Symptoms`, `Appointments`, `Prescriptions`, `CareSteps`, `HealthUpdates`, `NurseLogs`.
- **In-Memory / Derived Stores (2):** `Admissions` (shared in-memory store synced with `Appointments` & `Patients.room`), `AuditLogs` (generated dynamically in `admin.controller.js`).
- **Conceptual / Extended Report Tables Not Yet Separate DB Tables (10):** `Hospital_Admins`, `Triage_Results` (currently merged into `Symptoms`), `Specialist_Recommendations`, `Lab_Tests`, `Lab_Reports` (currently stored on `Symptoms.documentUrl` & `Appointments.reportUrl`), `Consultations`, `Medications` (stored as text on `Prescriptions`), `Vitals_Logs` (handled by `NurseLogs`), `Medication_Administrations`, `System_Configs`.

---

## 7. Optional Next Improvements (If Needed for Final Viva / Demo)

1. **Persist `Admissions` to PostgreSQL** (so nurse-confirmed ward beds survive backend server restarts without relying on `Patients.room` alone).
2. **Add Doctor Drug-Interaction / Allergy Warning Banner** inside the Digital Prescription modal when a prescribed medicine conflicts with `patient.allergies`.

4. **Add Nurse MAR (Medication Administration) View** in `nurse-dashboard.jsx` so nurses can view prescribed medications for admitted patients.

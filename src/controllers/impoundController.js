import crypto from 'crypto';
import { turso } from '../config/db.js';
import { sendResponse, sendError } from '../utils/apiResponse.js';

let tablesInitialized = false;

async function ensureImpoundTables() {
  if (tablesInitialized) return;
  await turso.execute(`
    CREATE TABLE IF NOT EXISTS vehicle_seizures (
      id TEXT PRIMARY KEY,
      incident_reference_number TEXT,
      plate_or_mot_number TEXT NOT NULL,
      offence_type TEXT,
      vehicle_type TEXT,
      vehicle_make TEXT,
      vehicle_color TEXT,
      driver_name TEXT NOT NULL,
      driver_license_number TEXT,
      driver_photo TEXT,
      date_arrested TEXT NOT NULL,
      fine_amount REAL DEFAULT 0,
      department TEXT NOT NULL,
      status TEXT DEFAULT 'impounded',
      officer_id TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await turso.execute(`
    CREATE TABLE IF NOT EXISTS vehicle_releases (
      id TEXT PRIMARY KEY,
      seizure_id TEXT,
      incident_reference_number TEXT,
      plate_or_mot_number TEXT NOT NULL,
      offence_type TEXT,
      vehicle_type TEXT,
      vehicle_make TEXT,
      vehicle_color TEXT,
      date_arrested TEXT,
      released_date TEXT NOT NULL,
      released_to TEXT NOT NULL,
      officer_name TEXT NOT NULL,
      department TEXT,
      citation_status TEXT DEFAULT 'Paid / Cleared',
      receipt_photo TEXT,
      driver_photo TEXT,
      officer_id TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);
  const alterStatements = [
    'ALTER TABLE vehicle_seizures ADD COLUMN plate_number TEXT',
    'ALTER TABLE vehicle_seizures ADD COLUMN mot_number TEXT',
    'ALTER TABLE vehicle_releases ADD COLUMN plate_number TEXT',
    'ALTER TABLE vehicle_releases ADD COLUMN mot_number TEXT',
    'ALTER TABLE vehicle_releases ADD COLUMN amount_cited REAL DEFAULT 0',
    "ALTER TABLE vehicle_releases ADD COLUMN citation_status TEXT DEFAULT 'Paid / Cleared'",
  ];
  for (const sql of alterStatements) {
    try {
      await turso.execute(sql);
    } catch {
      // Column already exists
    }
  }
  tablesInitialized = true;
}

function isFutureDate(dateStr) {
  if (!dateStr) return false;
  const todayStr = new Date().toISOString().slice(0, 10);
  return String(dateStr).slice(0, 10) > todayStr;
}

export const impoundController = {
  async lookupVehicle(req, res, next) {
    try {
      await ensureImpoundTables();
      const rawInput = (req.query.query || '').trim().toUpperCase();
      const rawQuery = rawInput.replace(/[^A-Z0-9]/g, '');
      if (!rawQuery) {
        return sendResponse(res, 200, 'No query provided', { incident: null, seizure: null });
      }

      // Extract middle ID if query is formatted like REF-<ID>-<DATETIME>
      const refParts = rawInput.split('-').filter(Boolean);
      const extractedId =
        refParts.length >= 3 && refParts[0] === 'REF'
          ? refParts.slice(1, -1).join('').replace(/[^A-Z0-9]/g, '')
          : rawQuery;

      const incidentRes = await turso.execute({
        sql: `
          SELECT
            i.reference_number,
            i.plate_number,
            i.body_number,
            i.vehicle_type,
            i.vehicle_make,
            i.vehicle_color,
            i.incident_date,
            GROUP_CONCAT(ot.title, ', ') AS offence_titles
          FROM incidents i
          LEFT JOIN incident_offences io ON i.id = io.incident_id
          LEFT JOIN offence_types ot ON io.offence_type_id = ot.id
          WHERE REPLACE(UPPER(COALESCE(i.reference_number, '')), '-', '') = ?
             OR REPLACE(UPPER(COALESCE(i.plate_number, '')), '-', '') IN (?, ?)
             OR REPLACE(UPPER(COALESCE(i.body_number, '')), '-', '') IN (?, ?)
          GROUP BY i.id
          ORDER BY i.created_at DESC
          LIMIT 1
        `,
        args: [rawQuery, rawQuery, extractedId, rawQuery, extractedId],
      });

      const seizureRes = await turso.execute({
        sql: `
          SELECT *
          FROM vehicle_seizures
          WHERE REPLACE(UPPER(COALESCE(plate_number, '')), '-', '') IN (?, ?)
             OR REPLACE(UPPER(COALESCE(mot_number, '')), '-', '') IN (?, ?)
             OR REPLACE(UPPER(COALESCE(plate_or_mot_number, '')), '-', '') IN (?, ?)
             OR REPLACE(UPPER(COALESCE(incident_reference_number, '')), '-', '') = ?
          ORDER BY created_at DESC
          LIMIT 1
        `,
        args: [rawQuery, extractedId, rawQuery, extractedId, rawQuery, extractedId, rawQuery],
      });

      return sendResponse(res, 200, 'Lookup complete', {
        incident: incidentRes.rows[0] || null,
        seizure: seizureRes.rows[0] || null,
      });
    } catch (err) {
      next(err);
    }
  },

  async createSeizure(req, res, next) {
    try {
      await ensureImpoundTables();
      const {
        incident_reference_number,
        plate_number,
        mot_number,
        plate_or_mot_number,
        offence_type,
        vehicle_type,
        vehicle_make,
        vehicle_color,
        driver_name,
        driver_license_number,
        driver_photo,
        date_arrested,
        fine_amount,
        department,
      } = req.body;

      const cleanPlate = (plate_number || '').trim().toUpperCase();
      const cleanMot = (mot_number || '').trim().toUpperCase();
      const combinedPlateOrMot =
        (plate_or_mot_number || '').trim().toUpperCase() ||
        [cleanPlate, cleanMot].filter(Boolean).join(' / ');

      if (!combinedPlateOrMot || !driver_name || !date_arrested || !department) {
        return sendError(
          res,
          400,
          'Plate or MOT number, driver name, date arrested, and department are required.'
        );
      }

      if (isFutureDate(date_arrested)) {
        return sendError(res, 400, 'Date arrested cannot be in the future.');
      }

      const id = `sz-${crypto.randomUUID()}`;
      await turso.execute({
        sql: `
          INSERT INTO vehicle_seizures (
            id, incident_reference_number, plate_number, mot_number, plate_or_mot_number,
            offence_type, vehicle_type, vehicle_make, vehicle_color, driver_name,
            driver_license_number, driver_photo, date_arrested, fine_amount,
            department, status, officer_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'impounded', ?)
        `,
        args: [
          id,
          incident_reference_number || null,
          cleanPlate || null,
          cleanMot || null,
          combinedPlateOrMot,
          offence_type || null,
          vehicle_type || null,
          vehicle_make || null,
          vehicle_color || null,
          driver_name.trim(),
          driver_license_number || null,
          driver_photo || null,
          date_arrested,
          Number(fine_amount) || 0,
          department,
          req.user?.id || null,
        ],
      });

      await turso.execute({
        sql: `
          UPDATE incidents
          SET status = 'cited'
          WHERE reference_number = ? OR REPLACE(UPPER(COALESCE(plate_number, '')), '-', '') = ?
        `,
        args: [
          incident_reference_number || '',
          (cleanPlate || combinedPlateOrMot).replace(/-/g, ''),
        ],
      });

      return sendResponse(res, 201, 'Vehicle seizure recorded successfully.', { id });
    } catch (err) {
      next(err);
    }
  },

  async listSeizures(req, res, next) {
    try {
      await ensureImpoundTables();
      const result = await turso.execute(
        'SELECT * FROM vehicle_seizures ORDER BY created_at DESC LIMIT 100'
      );
      return sendResponse(res, 200, 'Seizures retrieved', result.rows);
    } catch (err) {
      next(err);
    }
  },

  async createRelease(req, res, next) {
    try {
      await ensureImpoundTables();
      const {
        seizure_id,
        incident_reference_number,
        plate_number,
        mot_number,
        plate_or_mot_number,
        offence_type,
        vehicle_type,
        vehicle_make,
        vehicle_color,
        date_arrested,
        released_date,
        released_to,
        officer_name,
        department,
        amount_cited,
        citation_status = 'Paid / Cleared',
        receipt_photo,
        driver_photo,
      } = req.body;

      const cleanPlate = (plate_number || '').trim().toUpperCase();
      const cleanMot = (mot_number || '').trim().toUpperCase();
      const combinedPlateOrMot =
        (plate_or_mot_number || '').trim().toUpperCase() ||
        [cleanPlate, cleanMot].filter(Boolean).join(' / ');

      if (!combinedPlateOrMot || !released_date || !released_to || !officer_name) {
        return sendError(
          res,
          400,
          'Plate or MOT number, released date, released to, and officer name are required.'
        );
      }

      if (isFutureDate(date_arrested) || isFutureDate(released_date)) {
        return sendError(res, 400, 'Arrest date and released date cannot be in the future.');
      }

      const id = `rel-${crypto.randomUUID()}`;
      await turso.execute({
        sql: `
          INSERT INTO vehicle_releases (
            id, seizure_id, incident_reference_number, plate_number, mot_number, plate_or_mot_number,
            offence_type, vehicle_type, vehicle_make, vehicle_color,
            date_arrested, released_date, released_to, officer_name,
            department, amount_cited, citation_status, receipt_photo, driver_photo, officer_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        args: [
          id,
          seizure_id || null,
          incident_reference_number || null,
          cleanPlate || null,
          cleanMot || null,
          combinedPlateOrMot,
          offence_type || null,
          vehicle_type || null,
          vehicle_make || null,
          vehicle_color || null,
          date_arrested || null,
          released_date,
          released_to.trim(),
          officer_name.trim(),
          department || null,
          Number(amount_cited) || 0,
          citation_status,
          receipt_photo || null,
          driver_photo || null,
          req.user?.id || null,
        ],
      });

      const nextIncidentStatus =
        String(citation_status).toLowerCase().includes('paid') ? 'paid' : 'cited';

      await turso.execute({
        sql: `
          UPDATE incidents
          SET status = ?
          WHERE reference_number = ? OR REPLACE(UPPER(COALESCE(plate_number, '')), '-', '') = ?
        `,
        args: [
          nextIncidentStatus,
          incident_reference_number || '',
          (cleanPlate || combinedPlateOrMot).replace(/-/g, ''),
        ],
      });

      if (seizure_id) {
        await turso.execute({
          sql: "UPDATE vehicle_seizures SET status = 'released' WHERE id = ?",
          args: [seizure_id],
        });
      }

      return sendResponse(res, 201, 'Vehicle release recorded successfully.', { id });
    } catch (err) {
      next(err);
    }
  },

  async listReleases(req, res, next) {
    try {
      await ensureImpoundTables();
      const result = await turso.execute(
        'SELECT * FROM vehicle_releases ORDER BY created_at DESC LIMIT 100'
      );
      return sendResponse(res, 200, 'Releases retrieved', result.rows);
    } catch (err) {
      next(err);
    }
  },
};

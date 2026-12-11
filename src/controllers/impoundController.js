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
  const todayStr = new Date().toLocaleDateString('en-CA');
  return String(dateStr).slice(0, 10) > todayStr;
}

export const impoundController = {
  async lookupVehicle(req, res, next) {
    try {
      await ensureImpoundTables();
      const rawInput = (req.query.query || '').trim().toUpperCase();
      const mode = String(req.query.mode || 'reference').trim().toLowerCase();
      const rawQuery = rawInput.replace(/[^A-Z0-9]/g, '');
      if (!rawQuery) {
        return sendResponse(res, 200, 'No query provided', {
          incident: null,
          incidents: [],
          seizure: null,
          seizures: [],
        });
      }

      // Extract middle ID if query is formatted like REF-<ID>-<DATETIME>
      const refParts = rawInput.split('-').filter(Boolean);
      const extractedId =
        refParts.length >= 3 && refParts[0] === 'REF'
          ? refParts.slice(1, -1).join('').replace(/[^A-Z0-9]/g, '')
          : rawQuery;

      const isPartialMode = (mode === 'plate' || mode === 'mot') && rawQuery.length >= 2;
      const likePattern = `%${rawQuery}%`;

      const incidentWhere =
        mode === 'plate' && isPartialMode
          ? "REPLACE(UPPER(COALESCE(i.plate_number, '')), '-', '') LIKE ?"
          : mode === 'mot' && isPartialMode
          ? "REPLACE(UPPER(COALESCE(i.body_number, '')), '-', '') LIKE ?"
          : `REPLACE(UPPER(COALESCE(i.reference_number, '')), '-', '') = ?
             OR REPLACE(UPPER(COALESCE(i.id, '')), '-', '') = ?
             OR REPLACE(UPPER(COALESCE(i.plate_number, '')), '-', '') IN (?, ?)
             OR REPLACE(UPPER(COALESCE(i.body_number, '')), '-', '') IN (?, ?)`;

      const incidentArgs =
        (mode === 'plate' || mode === 'mot') && isPartialMode
          ? [likePattern]
          : [rawQuery, rawQuery, rawQuery, extractedId, rawQuery, extractedId];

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
            i.status,
            GROUP_CONCAT(ot.title, ', ') AS offence_titles
          FROM incidents i
          LEFT JOIN incident_offences io ON i.id = io.incident_id
          LEFT JOIN offence_types ot ON io.offence_type_id = ot.id
          WHERE ${incidentWhere}
          GROUP BY i.id
          ORDER BY i.created_at DESC
          LIMIT 10
        `,
        args: incidentArgs,
      });

      const seizureWhere =
        mode === 'plate' && isPartialMode
          ? `(
              REPLACE(UPPER(COALESCE(plate_number, '')), '-', '') LIKE ?
              OR REPLACE(UPPER(COALESCE(plate_or_mot_number, '')), '-', '') LIKE ?
            )`
          : mode === 'mot' && isPartialMode
          ? `(
              REPLACE(UPPER(COALESCE(mot_number, '')), '-', '') LIKE ?
              OR REPLACE(UPPER(COALESCE(plate_or_mot_number, '')), '-', '') LIKE ?
            )`
          : `(
              REPLACE(UPPER(COALESCE(plate_number, '')), '-', '') IN (?, ?)
              OR REPLACE(UPPER(COALESCE(mot_number, '')), '-', '') IN (?, ?)
              OR REPLACE(UPPER(COALESCE(plate_or_mot_number, '')), '-', '') IN (?, ?)
              OR REPLACE(UPPER(COALESCE(incident_reference_number, '')), '-', '') = ?
            )`;

      const seizureArgs =
        (mode === 'plate' || mode === 'mot') && isPartialMode
          ? [likePattern, likePattern]
          : [rawQuery, extractedId, rawQuery, extractedId, rawQuery, extractedId, rawQuery];

      const seizureRes = await turso.execute({
        sql: `
          SELECT *
          FROM vehicle_seizures
          WHERE status = 'impounded'
            AND ${seizureWhere}
          ORDER BY created_at DESC
          LIMIT 10
        `,
        args: seizureArgs,
      });

      return sendResponse(res, 200, 'Lookup complete', {
        incident: incidentRes.rows[0] || null,
        incidents: incidentRes.rows,
        seizure: seizureRes.rows[0] || null,
        seizures: seizureRes.rows,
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

      const parsedFine = Number(fine_amount) || 0;
      if (parsedFine < 0) {
        return sendError(res, 400, 'Fine amount cannot be negative.');
      }

      // Prevent duplicate active seizures: check by incident_reference_number when provided,
      // otherwise fall back to plate_number / mot_number
      const cleanRef = (incident_reference_number || '').trim().toUpperCase().replace(/-/g, '');
      const cleanPlateNorm = cleanPlate.replace(/-/g, '');
      const cleanMotNorm = cleanMot.replace(/-/g, '');
      const dupChecks = [];
      const dupArgs = [];
      if (cleanRef) {
        dupChecks.push("REPLACE(UPPER(COALESCE(incident_reference_number, '')), '-', '') = ?");
        dupArgs.push(cleanRef);
      } else {
        if (cleanPlateNorm) {
          dupChecks.push("REPLACE(UPPER(COALESCE(plate_number, '')), '-', '') = ?");
          dupArgs.push(cleanPlateNorm);
        }
        if (cleanMotNorm) {
          dupChecks.push("REPLACE(UPPER(COALESCE(mot_number, '')), '-', '') = ?");
          dupArgs.push(cleanMotNorm);
        }
      }
      if (dupChecks.length > 0) {
        const existingSeizure = await turso.execute({
          sql: `SELECT id FROM vehicle_seizures WHERE status = 'impounded' AND (${dupChecks.join(' OR ')}) LIMIT 1`,
          args: dupArgs,
        });
        if (existingSeizure.rows.length > 0) {
          return sendError(res, 409, 'This vehicle already has an active impound/seizure record.');
        }
      }

      const id = `SZ-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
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

      if (incident_reference_number) {
        await turso.execute({
          sql: `UPDATE incidents SET status = 'cited' WHERE reference_number = ?`,
          args: [incident_reference_number],
        });
      } else if (cleanPlate) {
        await turso.execute({
          sql: `UPDATE incidents SET status = 'cited' WHERE REPLACE(UPPER(COALESCE(plate_number, '')), '-', '') = ?`,
          args: [cleanPlate.replace(/-/g, '')],
        });
      }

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

      if (date_arrested && String(released_date).slice(0, 10) < String(date_arrested).slice(0, 10)) {
        return sendError(res, 400, 'Released date cannot be earlier than the arrest date.');
      }

      const parsedAmount = Number(amount_cited) || 0;
      if (parsedAmount < 0) {
        return sendError(res, 400, 'Amount cited cannot be negative.');
      }

      let resolvedSeizureId = seizure_id || null;
      if (resolvedSeizureId) {
        const seizureCheck = await turso.execute({
          sql: 'SELECT id, status FROM vehicle_seizures WHERE id = ? LIMIT 1',
          args: [resolvedSeizureId],
        });
        if (seizureCheck.rows.length === 0) {
          return sendError(res, 404, 'Referenced seizure record not found.');
        }
        if (seizureCheck.rows[0].status === 'released') {
          return sendError(res, 409, 'This vehicle seizure has already been released.');
        }
      } else {
        // Auto-link to an active impounded seizure if one exists
        const cleanRef = (incident_reference_number || '').trim().toUpperCase().replace(/-/g, '');
        const cleanPlateNorm = cleanPlate.replace(/-/g, '');
        const cleanMotNorm = cleanMot.replace(/-/g, '');
        const matchChecks = [];
        const matchArgs = [];
        if (cleanRef) {
          matchChecks.push("REPLACE(UPPER(COALESCE(incident_reference_number, '')), '-', '') = ?");
          matchArgs.push(cleanRef);
        }
        if (cleanPlateNorm) {
          matchChecks.push("REPLACE(UPPER(COALESCE(plate_number, '')), '-', '') = ?");
          matchArgs.push(cleanPlateNorm);
        }
        if (cleanMotNorm) {
          matchChecks.push("REPLACE(UPPER(COALESCE(mot_number, '')), '-', '') = ?");
          matchArgs.push(cleanMotNorm);
        }
        if (matchChecks.length > 0) {
          const activeSeizure = await turso.execute({
            sql: `SELECT id FROM vehicle_seizures WHERE status = 'impounded' AND (${matchChecks.join(' OR ')}) ORDER BY created_at DESC LIMIT 1`,
            args: matchArgs,
          });
          if (activeSeizure.rows.length > 0) {
            resolvedSeizureId = activeSeizure.rows[0].id;
          }
        }
      }

      const id = `REL-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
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
          resolvedSeizureId,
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

      if (incident_reference_number) {
        await turso.execute({
          sql: `UPDATE incidents SET status = ? WHERE reference_number = ?`,
          args: [nextIncidentStatus, incident_reference_number],
        });
      } else if (cleanPlate) {
        await turso.execute({
          sql: `UPDATE incidents SET status = ? WHERE REPLACE(UPPER(COALESCE(plate_number, '')), '-', '') = ?`,
          args: [nextIncidentStatus, cleanPlate.replace(/-/g, '')],
        });
      }

      if (resolvedSeizureId) {
        await turso.execute({
          sql: "UPDATE vehicle_seizures SET status = 'released' WHERE id = ?",
          args: [resolvedSeizureId],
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

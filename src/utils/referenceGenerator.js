import crypto from 'crypto';

/**
 * Generates a unique incident reference number.
 * Format: REF-<PlateOrMOT>-<YYYYMMDDHHmm> (e.g. REF-ABC123XY-202612030024)
 */
export const generateReferenceNumber = ({ plateNumber, bodyNumber, date } = {}) => {
  const now = date ? new Date(date) : new Date();
  const d = isNaN(now.getTime()) ? new Date() : now;
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hours = String(d.getHours()).padStart(2, '0');
  const mins = String(d.getMinutes()).padStart(2, '0');

  const rawId = (plateNumber || bodyNumber || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const identifier = rawId || crypto.randomBytes(3).toString('hex').toUpperCase();

  return `REF-${identifier}-${year}${month}${day}${hours}${mins}`;
};

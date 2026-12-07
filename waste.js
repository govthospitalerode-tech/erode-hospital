// Firestore endpoint for the biomedical waste dashboard.
// Uses the existing Firebase project and its `waste_records` collection.

let db;
try {
  db = require('./firebase.config').db;
} catch (error) {
  console.error('[waste.js] Could not load Firebase config:', error.message);
}

const admin = require('firebase-admin');
const COLLECTION = 'waste_records';
const HOSPITAL_TOTAL_NAMES = new Set(['hospital total', 'hospital-wide total']);

function numberOrZero(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function round3(value) {
  return Number(value.toFixed(3));
}

function isHospitalTotal(record) {
  const ward = String(record.ward || '').trim().toLowerCase();
  return record.record_type === 'hospital_total' || HOSPITAL_TOTAL_NAMES.has(ward);
}

function normalizeRecord(rawRecord) {
  const record = { ...rawRecord };
  let yellow = numberOrZero(record.yellow_kg);
  let red = numberOrZero(record.red_kg);
  let blue = numberOrZero(record.blue_kg);
  let white = numberOrZero(record.white_kg);

  // Support older records created with the legacy category/quantity_kg shape.
  if (
    record.yellow_kg == null && record.red_kg == null &&
    record.blue_kg == null && record.white_kg == null &&
    record.quantity_kg != null
  ) {
    const category = String(record.category || '').toLowerCase();
    const quantity = numberOrZero(record.quantity_kg);
    if (category.includes('yellow')) yellow = quantity;
    else if (category.includes('red')) red = quantity;
    else if (category.includes('blue')) blue = quantity;
    else if (category.includes('white')) white = quantity;
  }

  const colorTotal = yellow + red + blue + white;
  const storedTotal = numberOrZero(record.total_weight_kg);
  const legacyTotal = numberOrZero(record.quantity_kg);
  const totalWeight = storedTotal || colorTotal || legacyTotal;

  return {
    ...record,
    date: String(record.date || '').slice(0, 10),
    // In legacy imports `category` is the bag colour, not the ward name.
    ward: String(record.ward || record.department || 'Unassigned').trim(),
    yellow_kg: round3(yellow),
    red_kg: round3(red),
    blue_kg: round3(blue),
    white_kg: round3(white),
    total_bags: Math.max(0, Math.round(numberOrZero(record.total_bags))),
    total_weight_kg: round3(totalWeight)
  };
}

function aggregate(records) {
  const hospitalTotalDates = new Set(
    records.filter(isHospitalTotal).map(record => record.date).filter(Boolean)
  );

  // On a date with a hospital-wide total, use that total instead of adding it
  // to ward rows for the same date. This prevents mixed-granularity double counts.
  const effectiveRecords = records.filter(record => {
    if (!hospitalTotalDates.has(record.date)) return !isHospitalTotal(record);
    return isHospitalTotal(record);
  });

  const byWard = {};
  const byMonth = {};
  const byBagColor = { yellow: 0, red: 0, blue: 0, white: 0 };
  const monthlyDepartments = {};

  effectiveRecords.forEach(record => {
    const month = record.date.slice(0, 7);
    const totalWeight = numberOrZero(record.total_weight_kg);

    if (month) byMonth[month] = (byMonth[month] || 0) + totalWeight;

    byBagColor.yellow += numberOrZero(record.yellow_kg);
    byBagColor.red += numberOrZero(record.red_kg);
    byBagColor.blue += numberOrZero(record.blue_kg);
    byBagColor.white += numberOrZero(record.white_kg);

    // Hospital totals are deliberately kept out of ward/department rankings.
    if (!isHospitalTotal(record) && record.ward !== 'Unassigned') {
      byWard[record.ward] = (byWard[record.ward] || 0) + totalWeight;

      if (month) {
        const key = `${month}::${record.ward}`;
        if (!monthlyDepartments[key]) {
          monthlyDepartments[key] = {
            month,
            ward: record.ward,
            total_weight_kg: 0,
            total_bags: 0,
            yellow_kg: 0,
            red_kg: 0,
            blue_kg: 0,
            white_kg: 0
          };
        }

        const row = monthlyDepartments[key];
        row.total_weight_kg += totalWeight;
        row.total_bags += numberOrZero(record.total_bags);
        row.yellow_kg += numberOrZero(record.yellow_kg);
        row.red_kg += numberOrZero(record.red_kg);
        row.blue_kg += numberOrZero(record.blue_kg);
        row.white_kg += numberOrZero(record.white_kg);
      }
    }
  });

  const sortedByMonth = Object.keys(byMonth).sort().reduce((result, month) => {
    result[month] = round3(byMonth[month]);
    return result;
  }, {});

  const sortedByWard = Object.entries(byWard)
    .sort((a, b) => b[1] - a[1])
    .reduce((result, [ward, weight]) => {
      result[ward] = round3(weight);
      return result;
    }, {});

  const monthlyDepartmentRows = Object.values(monthlyDepartments)
    .map(row => Object.fromEntries(
      Object.entries(row).map(([key, value]) => [
        key,
        typeof value === 'number' ? round3(value) : value
      ])
    ))
    .sort((a, b) => b.month.localeCompare(a.month) || b.total_weight_kg - a.total_weight_kg);

  const totalKg = round3(effectiveRecords.reduce(
    (sum, record) => sum + numberOrZero(record.total_weight_kg), 0
  ));
  const totalBags = effectiveRecords.reduce(
    (sum, record) => sum + numberOrZero(record.total_bags), 0
  );

  const now = new Date();
  const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const topWard = Object.entries(byWard)
    .sort((a, b) => b[1] - a[1])[0]?.[0] || '—';

  return {
    byWard: sortedByWard,
    byMonth: sortedByMonth,
    byBagColor: Object.fromEntries(
      Object.entries(byBagColor).map(([color, weight]) => [color, round3(weight)])
    ),
    monthlyDepartments: monthlyDepartmentRows,
    summary: {
      totalKg,
      totalBags,
      thisMonthKg: sortedByMonth[currentMonth] || 0,
      topWard,
      count: records.length
    }
  };
}

function validDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();

  if (!db) {
    return res.status(500).json({
      success: false,
      error: 'Firebase is not initialized. Check the existing project credentials.'
    });
  }

  try {
    if (req.method === 'GET') {
      const snapshot = await db.collection(COLLECTION).orderBy('date').get();
      const records = snapshot.docs.map(document =>
        normalizeRecord({ id: document.id, ...document.data() })
      );

      return res.status(200).json({
        success: true,
        records,
        ...aggregate(records)
      });
    }

    if (req.method === 'POST') {
      const authorization = req.headers.authorization || '';
      const tokenMatch = authorization.match(/^Bearer\s+(.+)$/i);

      if (!tokenMatch) {
        return res.status(401).json({ success: false, error: 'Staff sign-in is required.' });
      }

      let verifiedUser;
      try {
        verifiedUser = await admin.auth().verifyIdToken(tokenMatch[1]);
      } catch (_error) {
        return res.status(401).json({ success: false, error: 'Your sign-in expired. Sign in again.' });
      }

      const { date, ward } = req.body || {};
      if (!validDate(String(date || '')) || !ward || String(ward).length > 100) {
        return res.status(400).json({ success: false, error: 'Enter a valid date and ward.' });
      }

      const inputNumbers = {
        yellow_kg: req.body.yellow_kg,
        red_kg: req.body.red_kg,
        blue_kg: req.body.blue_kg,
        white_kg: req.body.white_kg,
        total_bags: req.body.total_bags
      };

      for (const [field, value] of Object.entries(inputNumbers)) {
        if (value == null || value === '') continue;
        const number = Number(value);
        if (!Number.isFinite(number) || number < 0) {
          return res.status(400).json({
            success: false,
            error: `${field} must be a non-negative number.`
          });
        }
      }

      const yellow = numberOrZero(inputNumbers.yellow_kg);
      const red = numberOrZero(inputNumbers.red_kg);
      const blue = numberOrZero(inputNumbers.blue_kg);
      const white = numberOrZero(inputNumbers.white_kg);
      const totalBags = numberOrZero(inputNumbers.total_bags);
      const totalWeight = round3(yellow + red + blue + white);

      if (!Number.isInteger(totalBags)) {
        return res.status(400).json({ success: false, error: 'Total bags must be a whole number.' });
      }
      if (totalWeight <= 0) {
        return res.status(400).json({ success: false, error: 'Enter a weight for at least one bag colour.' });
      }

      // Prevent accidental duplicate submissions for one ward on one day.
      const sameDate = await db.collection(COLLECTION)
        .where('date', '==', date)
        .limit(500)
        .get();
      const alreadyExists = sameDate.docs.some(document =>
        String(document.data().ward || '').trim().toLowerCase() === String(ward).trim().toLowerCase()
      );

      if (alreadyExists) {
        return res.status(409).json({
          success: false,
          error: 'An entry for this ward and date already exists.'
        });
      }

      const newRecord = {
        date,
        ward: String(ward).trim(),
        yellow_kg: yellow,
        red_kg: red,
        blue_kg: blue,
        white_kg: white,
        total_bags: totalBags,
        total_weight_kg: totalWeight,
        submittedBy: verifiedUser.email || verifiedUser.uid,
        createdAt: new Date().toISOString()
      };

      const documentRef = await db.collection(COLLECTION).add(newRecord);
      return res.status(201).json({
        success: true,
        record: { id: documentRef.id, ...newRecord }
      });
    }

    return res.status(405).json({ success: false, error: 'Method not allowed.' });
  } catch (error) {
    console.error('[waste.js] Error:', error.message);
    return res.status(500).json({ success: false, error: 'Waste data could not be loaded or saved.' });
  }
};

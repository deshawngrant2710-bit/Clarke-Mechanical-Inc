// Calendar dates for the business are New York dates.
//
// `new Date().toISOString().slice(0, 10)` gives the date in UTC, which rolls over to
// "tomorrow" at 7 PM (8 PM in summer) Eastern — so a job closed at 9 PM was being
// stamped with the next day's date. Always use these for "what day is it".
const TZ = 'America/New_York';
const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

// YYYY-MM-DD in New York for any moment (default: now).
const isoNY = (d = new Date()) => {
  const p = Object.fromEntries(fmt.formatToParts(d instanceof Date ? d : new Date(d)).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
};
const todayNY = () => isoNY(new Date());

module.exports = { TZ, isoNY, todayNY };

const slots = {
  'agamajung-discover': '20 9,15,21 * * *',
  'agamajung-collect': '40 9,15,21 * * *',
  'agamajung-discover-sources': '5 10 * * *',
  'agamajung-backfill': '30 3 * * *',
  'agamajung-crawler': '30 9,20 * * *',
};

function kstMinute(now) {
  const date = new Date(now.getTime() + 9 * 3_600_000);
  return date.getUTCHours() * 60 + date.getUTCMinutes();
}

function slotMinutes(name) {
  const [minute, hours] = slots[name].split(' ');
  return hours.split(',').map(hour => Number(hour) * 60 + Number(minute));
}

function formatMinute(slot) {
  return [Math.floor(slot / 60), slot % 60].map(part => String(part).padStart(2, '0')).join(':');
}

const collectorCommands = {
  'agamajung-discover': 'discover',
  'agamajung-collect': 'collect',
  'agamajung-discover-sources': 'discover-sources',
  'agamajung-backfill': 'backfill-engine',
};

function isPm2CollectorJob(command) {
  return typeof command === 'string' && collectorCommands[process.env.AGAMAJUNG_PM2_JOB] === command;
}

function collectorSlotTimesFor(name) {
  return slotMinutes(name).map(formatMinute);
}

function collectorSlotTimes() {
  return collectorSlotTimesFor(process.env.AGAMAJUNG_PM2_JOB);
}

// One directional grace: a delayed launch may run from the slot up to the
// configured number of minutes after it, never before the slot.
function slotDecision(name, now, graceMinutes = 1) {
  const kst = kstMinute(now);
  const minutes = Object.hasOwn(slots, name) ? slotMinutes(name) : [];
  const grace = Number.isSafeInteger(graceMinutes) && graceMinutes >= 0 ? graceMinutes : 1;
  const matched = minutes.find(slot => kst >= slot && kst <= slot + grace);
  return {
    kst_minute: kst,
    kst_time: formatMinute(kst),
    slots: minutes.map(formatMinute),
    matched_slot: matched === undefined ? null : formatMinute(matched),
    grace_minutes: grace,
    allowed: matched !== undefined,
  };
}

// PM2-side collector inventory is the single source for scheduled catch-up.
// The Instagram worker is deliberately not a collector job.
function pm2Schedules() {
  return Object.entries(collectorCommands).map(([name, job]) => ({
    job,
    enabled: true,
    times: collectorSlotTimesFor(name),
  }));
}

function graceMinutes() {
  const override = Number(process.env.AGAMAJUNG_PM2_SLOT_GRACE_MINUTES ?? 1);
  return Number.isSafeInteger(override) && override >= 0 ? override : 1;
}

module.exports = { graceMinutes, slots, kstMinute, slotMinutes, collectorSlotTimesFor,
  isPm2CollectorJob, collectorSlotTimes, slotDecision, pm2Schedules };

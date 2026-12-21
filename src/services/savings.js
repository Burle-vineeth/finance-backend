// Savings goals: the checks on what the admin enters, and the progress worked out from a goal's entries.
// Pure functions, so they are tested without a database (see test/savings.test.js).
const { HttpError } = require('../utils/httpError');
const { todayKey, keyToDate } = require('./schedule');

// Rounding leaves sums like 0.1 + 0.2 a hair off; anything closer than half a paisa counts as equal
const EPSILON = 0.005;
const MAX_AMOUNT = 1e12;
const MAX_MILESTONES = 20;

const round2 = (value) => Math.round(value * 100) / 100;
const rupees = (amount) => `₹${amount.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

const parseAmount = (value, label = 'Amount') => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new HttpError(400, `${label} must be a number greater than zero`);
  }
  const amount = round2(value);
  if (amount <= 0) throw new HttpError(400, `${label} must be at least ₹0.01`);
  if (amount > MAX_AMOUNT) throw new HttpError(400, `${label} is too large`);
  return amount;
};

const parseName = (value) => {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 60) throw new HttpError(400, 'Name must be 1 to 60 characters');
  return name;
};

const parseNote = (value) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new HttpError(400, 'Note must be text');
  const note = value.trim();
  if (note.length > 200) throw new HttpError(400, 'Note must be at most 200 characters');
  return note || undefined;
};

// An India day, YYYY-MM-DD, not after today; today when left out
const parseDay = (value, today = todayKey()) => {
  if (value === undefined || value === null || value === '') return today;
  const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? keyToDate(value) : null;
  if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, 'Date must be a date as YYYY-MM-DD');
  }
  if (value > today) throw new HttpError(400, 'Date can\'t be in the future');
  return value;
};

// The milestones as entered, checked, sorted, and ending at the target (added when left out),
// so a goal of ₹100 with [50, 10, 80] becomes [10, 50, 80, 100]
const normalizeMilestones = (values, target) => {
  if (values === undefined || values === null) values = [];
  if (!Array.isArray(values)) throw new HttpError(400, 'Milestones must be a list of amounts');
  const amounts = values.map((v) => parseAmount(v, 'Each milestone'));
  for (const amount of amounts) {
    if (amount > target + EPSILON) throw new HttpError(400, `A milestone (${rupees(amount)}) can't be more than the target (${rupees(target)})`);
  }
  const sorted = [...amounts].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) {
    if (Math.abs(sorted[i] - sorted[i - 1]) < EPSILON) throw new HttpError(400, `${rupees(sorted[i])} is set as a milestone twice`);
  }
  if (!sorted.length || Math.abs(sorted[sorted.length - 1] - target) >= EPSILON) sorted.push(target);
  else sorted[sorted.length - 1] = target;
  if (sorted.length > MAX_MILESTONES) throw new HttpError(400, `A goal can have at most ${MAX_MILESTONES} milestones, the target included`);
  return sorted;
};

// When an entry was made. One not saved yet (being checked before it is added) has no timestamp: it is the newest.
const madeAt = (entry) => (entry.createdAt ? new Date(entry.createdAt).getTime() : Infinity);

// Entries oldest first: by day, then in the order they were made
const chronological = (entries) => entries
  .map((entry, index) => ({ entry, index }))
  .sort((a, b) => a.entry.date.localeCompare(b.entry.date)
    || (madeAt(a.entry) - madeAt(b.entry))
    || a.index - b.index)
  .map(({ entry }) => entry);

const signed = (entry) => (entry.type === 'WITHDRAWAL' ? -entry.amount : entry.amount);

// The first entry, oldest first, after which more is taken out than was saved, or null when there is none.
// A withdrawal, a back-dated withdrawal or the removal of a deposit is refused when it would leave one.
const firstOverdrawn = (entries) => {
  let balance = 0;
  for (const entry of chronological(entries)) {
    balance = round2(balance + signed(entry));
    if (balance < -EPSILON) return { entry, balance };
  }
  return null;
};

// How far a goal has come. A milestone is reached while the amount saved is at or above it; reachedOn is the day
// the balance last climbed to it (so a milestone lost to a withdrawal, then reached again, shows the later day).
const goalProgress = (goal) => {
  const target = goal.targetAmount;
  const milestones = goal.milestones?.length ? goal.milestones : [target];
  const reachedOn = milestones.map(() => null);

  let balance = 0;
  let deposited = 0;
  let withdrawn = 0;
  const history = [];
  for (const entry of chronological(goal.entries || [])) {
    balance = round2(balance + signed(entry));
    if (entry.type === 'WITHDRAWAL') withdrawn += entry.amount;
    else deposited += entry.amount;
    milestones.forEach((amount, i) => {
      if (balance + EPSILON >= amount) reachedOn[i] = reachedOn[i] || entry.date;
      else reachedOn[i] = null;
    });
    history.push({
      id: entry._id, type: entry.type, amount: entry.amount, date: entry.date, note: entry.note, balanceAfter: balance,
    });
  }

  const saved = Math.max(0, balance);
  const steps = milestones.map((amount, i) => ({
    // Each milestone is a level: level 1 runs from ₹0 to the first milestone, level 2 from there to the second...
    level: i + 1,
    from: i ? milestones[i - 1] : 0,
    amount,
    reached: reachedOn[i] !== null,
    reachedOn: reachedOn[i],
    percentOfTarget: round2((amount / target) * 100),
    // How much this step adds after the one before it
    step: round2(amount - (i ? milestones[i - 1] : 0)),
  }));
  const next = steps.find((m) => !m.reached) || null;

  // The level being worked on, and how far into it the savings are: with levels ₹10, ₹50, ₹80, ₹100 and ₹65 saved,
  // level 3 (₹50 to ₹80) is current and half done (₹15 of its ₹30). Null once every level is reached.
  const currentLevel = next && {
    level: next.level,
    from: next.from,
    to: next.amount,
    saved: round2(Math.max(0, saved - next.from)),
    size: next.step,
    remaining: round2(next.amount - saved),
    percent: Math.min(100, Math.max(0, round2(((saved - next.from) / next.step) * 100))),
  };

  return {
    id: goal._id,
    name: goal.name,
    targetAmount: target,
    saved,
    deposited: round2(deposited),
    withdrawn: round2(withdrawn),
    remaining: round2(Math.max(0, target - saved)),
    percent: round2(Math.min(100, (saved / target) * 100)),
    completed: saved + EPSILON >= target,
    milestonesReached: steps.filter((m) => m.reached).length,
    milestones: steps,
    nextMilestone: next && { amount: next.amount, remaining: round2(next.amount - saved), index: steps.indexOf(next) },
    currentLevel,
    levelCount: steps.length,
    // Newest first, for the history list
    entries: history.reverse(),
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
  };
};

module.exports = {
  EPSILON, MAX_MILESTONES, parseAmount, parseName, parseNote, parseDay, normalizeMilestones, chronological, firstOverdrawn, goalProgress, rupees,
};

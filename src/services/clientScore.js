// A client's credit score, out of 100 (higher is better), from how the client has repaid this business across all
// their loans, in four bands (see BANDS): Excellent 80-100, Good 60-79, Fair 40-59, Poor 0-39.
//
// Every payment has a 15-day allowance (GRACE_DAYS): nothing counts against the client until it is more than 15 days
// late. A loan repaid in full within 15 days of its last due date is a good loan, however its installments went.
// A loan still running is judged by its installments: those due more than 15 days ago should be paid by now.
// Late fees aren't considered at all: only the loan's agreed installments (its expected return) count.
//
// Each loan is in one of three states:
//   finished  repaid in full: judged by how many days past its last due date + 15 it was completed
//   ended     past its last due date + 15 and not repaid: late by the days since then
//   running   within its term (or its 15 days after it): judged by its installments with their 15-day allowance
//             (a loan with no installment due yet isn't judged)
//
// Four parts, each scored 0-100 and weighted; the score is their weighted average.
//   repaid on time  45  each loan, weighted by the money it covers: a finished or ended loan by how late it was
//                       (or is) past its 15 days: on time 100, 1-7 days 75, 8-30 days 40, 31-90 days 15, later 0;
//                       a running loan by the share paid of what fell due more than 15 days ago
//   current dues    30  the longest any unpaid loan is behind past its 15 days today (same steps)
//   track record    15  loans repaid in full: none yet 50, one 70, two 85, three or more 100; a written-off loan 0
//   history length  10  time since the first loan: a year or more full marks
// A client with no loans, or none with an installment due yet, has no score (like CIBIL's "no history").
//
// Scores are worked out only when the admin refreshes a client, and stored on the client with when that was.
const { timelineOf, dayKey, addDays, daysBetween, todayKey } = require('./schedule');

const GRACE_DAYS = 15;
const EPSILON = 0.005;

const PARTS = [
  { key: 'onTime', name: 'Repaid on time', weight: 45 },
  { key: 'currentDues', name: 'Current dues', weight: 30 },
  { key: 'trackRecord', name: 'Track record', weight: 15 },
  { key: 'history', name: 'History length', weight: 10 },
];

// The bands, best first: a score is in the first band whose floor it reaches. The app shows the same ranges.
const BANDS = [
  { name: 'Excellent', from: 80 },
  { name: 'Good', from: 60 },
  { name: 'Fair', from: 40 },
  { name: 'Poor', from: 0 },
];
const bandFor = (score) => BANDS.find((band) => score >= band.from).name;

// How much credit a payment earns when it is this many days past its 15-day allowance
const latenessCredit = (days) => {
  if (days <= 0) return 1;
  if (days <= 7) return 0.75;
  if (days <= 30) return 0.4;
  if (days <= 90) return 0.15;
  return 0;
};

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

// Where one loan stands today (installments only; late fees left out). repayments: [{ day, amount }], oldest first.
//   state      'finished', 'ended', 'running', or 'notDue' (running, nothing due yet)
//   weight     the money it is judged on: its expected return, or for a running loan what fell due 15+ days ago
//   credit     0-1, how well it was repaid (see the parts above)
//   daysLate   finished/ended: days past its last due date + 15; running: days its oldest unpaid installment is
//              past its own 15 days (0 when on track)
//   paidShare  running: the share paid of what fell due 15+ days ago
const loanStanding = (loan, repayments, today) => {
  const timeline = timelineOf(loan);
  const expected = loan.expectedReturnAmount;
  const lastDue = timeline.dueOn(timeline.total - 1);
  const graceEnd = addDays(lastDue, GRACE_DAYS);

  let paid = 0;
  let paidOn = null;
  for (const r of repayments) {
    paid += r.amount;
    if (!paidOn && paid + EPSILON >= expected) paidOn = r.day;
  }
  // A loan closed before its repayments were all in the ledger: closed on its closing day
  if (!paidOn && loan.status === 'CLOSED' && loan.resolvedAt) paidOn = dayKey(loan.resolvedAt);

  if (paidOn) {
    const daysLate = Math.max(0, daysBetween(graceEnd, paidOn));
    return { state: 'finished', weight: expected, credit: latenessCredit(daysLate), daysLate };
  }
  if (today > graceEnd) {
    const daysLate = daysBetween(graceEnd, today);
    return { state: 'ended', weight: expected, credit: latenessCredit(daysLate), daysLate };
  }

  // Running: what fell due more than 15 days ago should be paid by now
  const dueSoFar = timeline.dueAmount(timeline.installmentsDueBy(today));
  if (dueSoFar < EPSILON) return { state: 'notDue', weight: 0, credit: 0, daysLate: 0 };
  const dueBeyondAllowance = timeline.dueAmount(timeline.installmentsDueBy(addDays(today, -GRACE_DAYS)));
  const paidShare = dueBeyondAllowance < EPSILON ? 1 : Math.min(1, paid / dueBeyondAllowance);
  // The oldest installment not fully paid, and how far past its own 15 days it is
  const unpaidFrom = timeline.installmentsPaidBy(paid);
  const daysLate = unpaidFrom < timeline.total
    ? Math.max(0, daysBetween(addDays(timeline.dueOn(unpaidFrom), GRACE_DAYS), today))
    : 0;
  // With nothing yet due 15+ days ago, it is judged on what has fallen due so far (on track, so far)
  return {
    state: 'running', weight: dueBeyondAllowance < EPSILON ? dueSoFar : dueBeyondAllowance, credit: paidShare, daysLate, paidShare, dueBeyondAllowance,
  };
};

// The score of one client from their loans (lean) and each loan's repayments
//   repaymentsByLoan  Map of loan id -> [{ day, amount }] oldest first
const scoreClient = (loans, repaymentsByLoan, today = todayKey()) => {
  if (!loans.length) return { score: null, band: null, reason: 'No loans yet', factors: [] };

  const standings = loans.map((loan) => ({ loan, ...loanStanding(loan, repaymentsByLoan.get(String(loan._id)) || [], today) }));
  const judged = standings.filter((s) => s.state !== 'notDue' && s.weight > 0);
  if (!judged.length) return { score: null, band: null, reason: 'No installment due yet', factors: [] };

  const results = {};

  // Repaid on time: each loan's credit, weighted by the money it is judged on
  const totalWeight = judged.reduce((sum, s) => sum + s.weight, 0);
  const credit = judged.reduce((sum, s) => sum + s.weight * s.credit, 0);
  const done = judged.filter((s) => s.state !== 'running');
  const running = judged.filter((s) => s.state === 'running');
  const pieces = [];
  if (done.length) {
    const good = done.filter((s) => s.daysLate === 0).length;
    pieces.push(`${good} of ${plural(done.length, 'loan')} completed within ${GRACE_DAYS} days of the due date`);
  }
  // Running loans: the share paid of what fell due 15+ days ago; with nothing that old yet, they are on track
  const owing = running.filter((s) => s.dueBeyondAllowance >= EPSILON);
  if (owing.length) {
    const due = owing.reduce((sum, s) => sum + s.dueBeyondAllowance, 0);
    const paidPart = owing.reduce((sum, s) => sum + s.dueBeyondAllowance * s.paidShare, 0);
    pieces.push(`${Math.round((paidPart / due) * 100)}% paid of installments due 15+ days ago`);
  } else if (running.length) {
    pieces.push(`${plural(running.length, 'running loan')} on track`);
  }
  results.onTime = { score: (credit / totalWeight) * 100, summary: pieces.join(' · ') };

  // Current dues: the longest any unpaid loan is behind past its 15 days
  const worstDays = standings
    .filter((s) => s.state === 'ended' || s.state === 'running')
    .reduce((worst, s) => Math.max(worst, s.daysLate), 0);
  results.currentDues = {
    score: latenessCredit(worstDays) * 100,
    summary: worstDays > 0 ? `Behind by ${plural(worstDays, 'day')}, beyond the ${GRACE_DAYS}-day allowance` : 'Nothing behind beyond the 15-day allowance',
  };

  // Track record
  const closed = loans.filter((l) => l.status === 'CLOSED').length;
  const defaulted = loans.some((l) => l.status === 'DEFAULTED');
  results.trackRecord = defaulted
    ? { score: 0, summary: 'A loan was written off' }
    : { score: [50, 70, 85][closed] ?? 100, summary: closed ? `${plural(closed, 'loan')} repaid in full` : 'No loan repaid in full yet' };

  // History length
  const firstDay = loans.map((l) => dayKey(l.startDate)).sort()[0];
  const days = Math.max(0, daysBetween(firstDay, today));
  const months = Math.floor(days / 30);
  results.history = {
    score: Math.min(1, days / 365) * 100,
    summary: months ? `Borrowing for ${plural(months, 'month')}` : `First loan ${plural(days, 'day')} ago`,
  };

  const factors = PARTS.map((part) => ({ ...part, score: Math.round(results[part.key].score), summary: results[part.key].summary }));
  // From the rounded part scores, so the parts shown add up to the score
  const score = Math.round(factors.reduce((sum, f) => sum + f.weight * f.score, 0) / 100);
  return { score, band: bandFor(score), reason: null, factors };
};

// Scores for many clients at once. loans carry `client`; repayments are ledger REPAYMENT entries ({ loan, amount, date }).
// Returns a Map of client id -> score.
const scoreClients = (clientIds, loans, repayments, today = todayKey()) => {
  const repaymentsByLoan = new Map();
  for (const t of repayments) {
    const id = String(t.loan);
    repaymentsByLoan.set(id, [...(repaymentsByLoan.get(id) || []), { day: dayKey(t.date), amount: t.amount }]);
  }
  for (const list of repaymentsByLoan.values()) list.sort((a, b) => a.day.localeCompare(b.day));

  const loansByClient = new Map();
  for (const loan of loans) {
    const id = String(loan.client?._id || loan.client);
    loansByClient.set(id, [...(loansByClient.get(id) || []), loan]);
  }
  return new Map(clientIds.map((id) => [String(id), scoreClient(loansByClient.get(String(id)) || [], repaymentsByLoan, today)]));
};

module.exports = { scoreClient, scoreClients, bandFor, latenessCredit, loanStanding, PARTS, BANDS, GRACE_DAYS };

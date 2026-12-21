// Savings goals with milestones: the progress worked out from deposits and withdrawals, and the API around it
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { app, request, startDb, stopDb, clearDb, auth, seedTeam, today } = require('./helpers');
const { normalizeMilestones, goalProgress, firstOverdrawn, parseDay } = require('../src/services/savings');
const { addDays } = require('../src/services/schedule');

const entry = (type, amount, date, extra = {}) => ({ type, amount, date, ...extra });
const goal = (entries, { target = 100, milestones = [10, 50, 80, 100] } = {}) => ({ name: 'G', targetAmount: target, milestones, entries });

describe('savings logic (no database)', () => {
  it('sorts milestones and ends them at the target', () => {
    assert.deepEqual(normalizeMilestones([50, 10, 80], 100), [10, 50, 80, 100]);
    assert.deepEqual(normalizeMilestones([10, 50, 80, 100], 100), [10, 50, 80, 100]);
    assert.deepEqual(normalizeMilestones([], 100), [100]);
    assert.deepEqual(normalizeMilestones(undefined, 100), [100]);
    // Rounded to paise, and a hair off the target counts as the target
    assert.deepEqual(normalizeMilestones([10.004, 99.999], 100), [10, 100]);
  });

  it('refuses milestones above the target, twice the same, zero, negative or not numbers', () => {
    assert.throws(() => normalizeMilestones([120], 100), /can't be more than the target/);
    assert.throws(() => normalizeMilestones([50, 50], 100), /twice/);
    assert.throws(() => normalizeMilestones([0], 100), /greater than zero/);
    assert.throws(() => normalizeMilestones([-5], 100), /greater than zero/);
    assert.throws(() => normalizeMilestones(['10'], 100), /greater than zero/);
    assert.throws(() => normalizeMilestones('10,50', 100), /list/);
    assert.throws(() => normalizeMilestones(Array.from({ length: 20 }, (_, i) => i + 1), 100), /at most 20/);
  });

  it('reaches each milestone in turn, on the day the balance climbs to it (the example: 10, 50, 80, 100)', () => {
    const p = goalProgress(goal([
      entry('DEPOSIT', 10, '2026-01-01'),
      entry('DEPOSIT', 30, '2026-01-05'),
      entry('DEPOSIT', 25, '2026-01-09'),
    ]));
    assert.equal(p.saved, 65);
    assert.equal(p.remaining, 35);
    assert.equal(p.percent, 65);
    assert.equal(p.completed, false);
    assert.equal(p.milestonesReached, 2);
    assert.deepEqual(p.milestones.map((m) => [m.amount, m.reached, m.reachedOn, m.step]), [
      [10, true, '2026-01-01', 10],
      [50, true, '2026-01-09', 40],
      [80, false, null, 30],
      [100, false, null, 20],
    ]);
    assert.deepEqual(p.nextMilestone, { amount: 80, remaining: 15, index: 2 });
  });

  it('measures the current level from the milestone before it (₹65 saved of 10/50/80/100: level 3 half done)', () => {
    const p = goalProgress(goal([entry('DEPOSIT', 65, '2026-01-01')]));
    assert.equal(p.levelCount, 4);
    assert.deepEqual(p.currentLevel, { level: 3, from: 50, to: 80, saved: 15, size: 30, remaining: 15, percent: 50 });
    assert.deepEqual(p.milestones.map((m) => [m.level, m.from, m.amount]), [[1, 0, 10], [2, 10, 50], [3, 50, 80], [4, 80, 100]]);
  });

  it('starts each level at 0% the moment the one before it is reached', () => {
    const at = (amount) => goalProgress(goal(amount ? [entry('DEPOSIT', amount, '2026-01-01')] : [])).currentLevel;
    assert.deepEqual([at(0).level, at(0).percent], [1, 0]);
    assert.deepEqual([at(5).level, at(5).percent], [1, 50]);
    assert.deepEqual([at(10).level, at(10).percent], [2, 0]);
    assert.deepEqual([at(30).level, at(30).percent], [2, 50]);
    assert.deepEqual([at(99).level, at(99).percent, at(99).remaining], [4, 95, 1]);
    assert.equal(at(100), null);
    assert.equal(at(150), null);
  });

  it('uses the whole target as the only level when there are no milestones before it', () => {
    const p = goalProgress(goal([entry('DEPOSIT', 25, '2026-01-01')], { target: 100, milestones: [100] }));
    assert.deepEqual(p.currentLevel, { level: 1, from: 0, to: 100, saved: 25, size: 100, remaining: 75, percent: 25 });
  });

  it('completes the goal at the target, and caps percent at 100 when saving past it', () => {
    const p = goalProgress(goal([entry('DEPOSIT', 60, '2026-01-01'), entry('DEPOSIT', 60, '2026-01-02')]));
    assert.equal(p.saved, 120);
    assert.equal(p.percent, 100);
    assert.equal(p.remaining, 0);
    assert.equal(p.completed, true);
    assert.equal(p.milestonesReached, 4);
    assert.equal(p.nextMilestone, null);
    // One deposit can pass several milestones at once
    assert.deepEqual(p.milestones.map((m) => m.reachedOn), ['2026-01-01', '2026-01-01', '2026-01-02', '2026-01-02']);
  });

  it('loses a milestone to a withdrawal, and shows the later day when it is reached again', () => {
    const p = goalProgress(goal([
      entry('DEPOSIT', 55, '2026-01-01'),
      entry('WITHDRAWAL', 10, '2026-01-03'),
      entry('DEPOSIT', 5, '2026-01-07'),
    ]));
    assert.equal(p.saved, 50);
    assert.equal(p.deposited, 60);
    assert.equal(p.withdrawn, 10);
    assert.deepEqual(p.milestones.map((m) => m.reachedOn), ['2026-01-01', '2026-01-07', null, null]);
  });

  it('counts entries by their day, not the order they were typed in (back-dated deposits)', () => {
    const p = goalProgress(goal([
      entry('DEPOSIT', 40, '2026-01-10', { createdAt: new Date('2026-01-10') }),
      entry('DEPOSIT', 10, '2026-01-02', { createdAt: new Date('2026-01-11') }),
    ]));
    assert.deepEqual(p.milestones.map((m) => m.reachedOn), ['2026-01-02', '2026-01-10', null, null]);
    // History newest first, with the running balance
    assert.deepEqual(p.entries.map((e) => [e.date, e.balanceAfter]), [['2026-01-10', 50], ['2026-01-02', 10]]);
  });

  it('adds paise without floating-point drift', () => {
    const p = goalProgress(goal([entry('DEPOSIT', 0.1, '2026-01-01'), entry('DEPOSIT', 0.2, '2026-01-01')], { target: 0.3, milestones: [0.3] }));
    assert.equal(p.saved, 0.3);
    assert.equal(p.completed, true);
  });

  it('starts empty: nothing saved, first milestone next', () => {
    const p = goalProgress(goal([]));
    assert.equal(p.saved, 0);
    assert.equal(p.percent, 0);
    assert.deepEqual(p.nextMilestone, { amount: 10, remaining: 10, index: 0 });
  });

  it('finds the first point where more was taken out than saved', () => {
    assert.equal(firstOverdrawn([entry('DEPOSIT', 50, '2026-01-01'), entry('WITHDRAWAL', 50, '2026-01-02')]), null);
    const bad = firstOverdrawn([entry('DEPOSIT', 50, '2026-01-05'), entry('WITHDRAWAL', 20, '2026-01-02')]);
    assert.equal(bad.entry.date, '2026-01-02');
    assert.equal(bad.balance, -20);
  });

  it('takes days as YYYY-MM-DD, not in the future', () => {
    assert.equal(parseDay(undefined, '2026-05-05'), '2026-05-05');
    assert.equal(parseDay('2026-05-01', '2026-05-05'), '2026-05-01');
    assert.throws(() => parseDay('2026-05-06', '2026-05-05'), /future/);
    assert.throws(() => parseDay('2026-02-30', '2026-05-05'), /YYYY-MM-DD/);
    assert.throws(() => parseDay('05/01/2026', '2026-05-05'), /YYYY-MM-DD/);
  });
});

describe('savings API', () => {
  before(startDb);
  after(stopDb);
  beforeEach(clearDb);

  const api = (token) => ({
    list: () => request(app).get('/api/savings').set(auth(token)),
    create: (body) => request(app).post('/api/savings').set(auth(token)).send(body),
    update: (id, body) => request(app).patch(`/api/savings/${id}`).set(auth(token)).send(body),
    remove: (id) => request(app).delete(`/api/savings/${id}`).set(auth(token)),
    add: (id, body) => request(app).post(`/api/savings/${id}/entries`).set(auth(token)).send(body),
    removeEntry: (id, entryId) => request(app).delete(`/api/savings/${id}/entries/${entryId}`).set(auth(token)),
  });

  it('runs a goal from start to finish: create, save in steps, reach each milestone', async () => {
    const { admin } = await seedTeam();
    const s = api(admin);
    const created = await s.create({ name: '  New bike  ', targetAmount: 100, milestones: [80, 10, 50] });
    assert.equal(created.status, 201);
    const g = created.body.data;
    assert.equal(g.name, 'New bike');
    assert.deepEqual(g.milestones.map((m) => m.amount), [10, 50, 80, 100]);
    assert.equal(g.saved, 0);

    const reached = [];
    for (const amount of [10, 40, 30, 20]) {
      const res = await s.add(g.id, { amount, date: today() });
      assert.equal(res.status, 201);
      reached.push(res.body.data.milestonesReached);
    }
    assert.deepEqual(reached, [1, 2, 3, 4]);
    const done = (await s.list()).body.data[0];
    assert.equal(done.saved, 100);
    assert.equal(done.completed, true);
    assert.equal(done.entries.length, 4);
  });

  it('never touches the business ledger or cash on hand', async () => {
    const { admin } = await seedTeam();
    const s = api(admin);
    const before = (await request(app).get('/api/transactions/cash').set(auth(admin))).body.data;
    const g = (await s.create({ name: 'Gold', targetAmount: 5000 })).body.data;
    await s.add(g.id, { amount: 2000 });
    const after = (await request(app).get('/api/transactions/cash').set(auth(admin))).body.data;
    assert.deepEqual(after, before);
    assert.equal((await request(app).get('/api/transactions').set(auth(admin))).body.data.length, 0);
  });

  it('keeps several goals apart, newest first', async () => {
    const { admin } = await seedTeam();
    const s = api(admin);
    const a = (await s.create({ name: 'A', targetAmount: 100 })).body.data;
    const b = (await s.create({ name: 'B', targetAmount: 200 })).body.data;
    await s.add(a.id, { amount: 30 });
    await s.add(b.id, { amount: 70 });
    const list = (await s.list()).body.data;
    assert.deepEqual(list.map((x) => [x.name, x.saved]), [['B', 70], ['A', 30]]);
  });

  it('refuses a bad goal', async () => {
    const { admin } = await seedTeam();
    const s = api(admin);
    assert.equal((await s.create({ name: '', targetAmount: 100 })).status, 400);
    assert.equal((await s.create({ name: 'X', targetAmount: 0 })).status, 400);
    assert.equal((await s.create({ name: 'X', targetAmount: '100' })).status, 400);
    const over = await s.create({ name: 'X', targetAmount: 100, milestones: [150] });
    assert.equal(over.status, 400);
    assert.match(over.body.error, /more than the target/);
    assert.equal((await s.list()).body.data.length, 0);
  });

  it('refuses a withdrawal larger than what was saved by its day, including back-dated ones', async () => {
    const { admin } = await seedTeam();
    const s = api(admin);
    const g = (await s.create({ name: 'Trip', targetAmount: 100, milestones: [50] })).body.data;
    const yesterday = addDays(today(), -1);
    await s.add(g.id, { amount: 60, date: today() });

    const tooMuch = await s.add(g.id, { type: 'WITHDRAWAL', amount: 70 });
    assert.equal(tooMuch.status, 400);
    assert.match(tooMuch.body.error, /Only ₹60 is saved/);
    // Yesterday nothing had been saved yet
    const backDated = await s.add(g.id, { type: 'WITHDRAWAL', amount: 10, date: yesterday });
    assert.equal(backDated.status, 400);
    assert.match(backDated.body.error, /Only ₹0 is saved/);

    const ok = await s.add(g.id, { type: 'WITHDRAWAL', amount: 15, note: 'Train tickets' });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.data.saved, 45);
    // The ₹50 milestone was lost again
    assert.equal(ok.body.data.milestones[0].reached, false);
    assert.equal(ok.body.data.entries[0].note, 'Train tickets');
  });

  it('refuses a back-dated withdrawal that would leave a later one without cover', async () => {
    const { admin } = await seedTeam();
    const s = api(admin);
    const g = (await s.create({ name: 'X', targetAmount: 100 })).body.data;
    const d = (n) => addDays(today(), -n);
    await s.add(g.id, { amount: 50, date: d(5) });
    await s.add(g.id, { type: 'WITHDRAWAL', amount: 40, date: d(1) });
    const res = await s.add(g.id, { type: 'WITHDRAWAL', amount: 20, date: d(3) });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /later withdrawal/);
  });

  it('refuses future dates, bad amounts and unknown types', async () => {
    const { admin } = await seedTeam();
    const s = api(admin);
    const g = (await s.create({ name: 'X', targetAmount: 100 })).body.data;
    assert.equal((await s.add(g.id, { amount: 10, date: addDays(today(), 1) })).status, 400);
    assert.equal((await s.add(g.id, { amount: -10 })).status, 400);
    assert.equal((await s.add(g.id, { amount: 0 })).status, 400);
    assert.equal((await s.add(g.id, { amount: 10, type: 'GIFT' })).status, 400);
    assert.equal((await s.add(g.id, { amount: 10, note: 'x'.repeat(201) })).status, 400);
    assert.equal((await s.list()).body.data[0].entries.length, 0);
  });

  it('removes an entry made by mistake, but not a deposit a withdrawal relies on', async () => {
    const { admin } = await seedTeam();
    const s = api(admin);
    const g = (await s.create({ name: 'X', targetAmount: 100 })).body.data;
    const dep = (await s.add(g.id, { amount: 50 })).body.data.entries[0];
    const wd = (await s.add(g.id, { type: 'WITHDRAWAL', amount: 20 })).body.data.entries[0];

    const blocked = await s.removeEntry(g.id, dep.id);
    assert.equal(blocked.status, 400);
    assert.match(blocked.body.error, /needs this deposit/);

    assert.equal((await s.removeEntry(g.id, wd.id)).body.data.saved, 50);
    const empty = await s.removeEntry(g.id, dep.id);
    assert.equal(empty.status, 200);
    assert.equal(empty.body.data.saved, 0);
    assert.equal((await s.removeEntry(g.id, dep.id)).status, 404);
  });

  it('changes the target and milestones, keeping progress', async () => {
    const { admin } = await seedTeam();
    const s = api(admin);
    const g = (await s.create({ name: 'X', targetAmount: 100, milestones: [10, 50, 80] })).body.data;
    await s.add(g.id, { amount: 60 });

    // Raise the target alone: the milestones before the old target stay, the new target is the last
    const raised = await s.update(g.id, { targetAmount: 200 });
    assert.equal(raised.status, 200);
    assert.deepEqual(raised.body.data.milestones.map((m) => m.amount), [10, 50, 80, 200]);
    assert.equal(raised.body.data.percent, 30);

    const replaced = await s.update(g.id, { name: 'Renamed', milestones: [25, 100, 150] });
    assert.equal(replaced.body.data.name, 'Renamed');
    assert.deepEqual(replaced.body.data.milestones.map((m) => [m.amount, m.reached]), [[25, true], [100, false], [150, false], [200, false]]);

    // Lowering the target below a milestone is refused, and nothing changes
    const lowered = await s.update(g.id, { targetAmount: 120 });
    assert.equal(lowered.status, 400);
    assert.equal((await s.list()).body.data[0].targetAmount, 200);
  });

  it('loads one goal for its own screen', async () => {
    const { admin } = await seedTeam();
    const s = api(admin);
    const g = (await s.create({ name: 'X', targetAmount: 100, milestones: [10, 50, 80] })).body.data;
    await s.add(g.id, { amount: 65 });
    const one = await request(app).get(`/api/savings/${g.id}`).set(auth(admin));
    assert.equal(one.status, 200);
    assert.equal(one.body.data.currentLevel.level, 3);
    assert.equal(one.body.data.currentLevel.percent, 50);
    assert.equal((await request(app).get('/api/savings/6aaa21e159018d54f440a5a9').set(auth(admin))).status, 404);
    assert.equal((await request(app).get('/api/savings/nope').set(auth(admin))).status, 404);
  });

  it('deletes a goal', async () => {
    const { admin } = await seedTeam();
    const s = api(admin);
    const g = (await s.create({ name: 'X', targetAmount: 100 })).body.data;
    assert.equal((await s.remove(g.id)).status, 200);
    assert.equal((await s.list()).body.data.length, 0);
    assert.equal((await s.remove(g.id)).status, 404);
    assert.equal((await s.remove('not-an-id')).status, 404);
  });

  it('refuses one of two changes saved at once from the same version, instead of losing it', async () => {
    const { admin } = await seedTeam();
    const s = api(admin);
    const g = (await s.create({ name: 'X', targetAmount: 100 })).body.data;
    await s.add(g.id, { amount: 50 });
    const results = await Promise.all([
      s.add(g.id, { type: 'WITHDRAWAL', amount: 50 }),
      s.add(g.id, { type: 'WITHDRAWAL', amount: 50 }),
    ]);
    const statuses = results.map((r) => r.status).sort();
    assert.ok(statuses.includes(201), `one goes through: ${statuses}`);
    // The other is refused, either as a conflict or because the money is gone
    assert.ok(statuses.some((st) => st === 409 || st === 400), `one is refused: ${statuses}`);
    assert.equal((await s.list()).body.data[0].saved, 0);
  });

  it('is the admin\'s only: staff and signed-out callers are refused', async () => {
    const { staff } = await seedTeam();
    assert.equal((await api(staff).list()).status, 403);
    assert.equal((await request(app).get('/api/savings')).status, 401);
  });
});

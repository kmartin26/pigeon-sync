// The selection of a plan is checked by the command line with its arguments,
// before it decides to connect: it must not load ssh2.
jest.mock('ssh2', () => {
  throw new Error('ssh2 must not be loaded');
});

test('the selection loads without ssh2', () => {
  const { normalizeSelection, SelectionError } = require('../../src/core/sync/selection');
  expect(normalizeSelection(['a/', 'a/b'])).toEqual(['a']);
  expect(() => normalizeSelection(['../x'])).toThrow(SelectionError);
});

test('the planner loads ssh2: the mock is in force', () => {
  expect(() => require('../../src/core/sync/syncPlan')).toThrow('ssh2 must not be loaded');
});

// The end of a connection or of a service, for the work in progress.
const { default: EndEvent } = require('../../src/core/endEvent');

describe('EndEvent', () => {
  test('calls every listener, then throws the first exception', () => {
    const ending = new EndEvent();
    const calls = [];
    ending.on(() => {
      calls.push('first');
      throw new Error('first');
    });
    ending.on(() => {
      calls.push('second');
      throw new Error('second');
    });
    ending.on(error => calls.push(error.message));

    expect(() => ending.emit(new Error('ended'))).toThrow(/^first$/);
    expect(calls).toEqual(['first', 'second', 'ended']);
    expect(ending.size).toBe(0);
  });

  test('ends once, and calls a later listener at once', () => {
    const ending = new EndEvent();
    const listener = jest.fn();
    ending.on(listener);
    ending.emit(new Error('ended'));
    ending.emit(new Error('again'));
    expect(listener).toHaveBeenCalledTimes(1);

    const later = jest.fn();
    ending.on(later);
    expect(later).toHaveBeenCalledWith(new Error('ended'));
  });

  test('calls no listener that left', () => {
    const ending = new EndEvent();
    const listener = jest.fn();
    ending.on(listener)();
    ending.emit(new Error('ended'));
    expect(listener).not.toHaveBeenCalled();
  });
});

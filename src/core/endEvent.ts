export type EndListener = (error: Error) => void;
// Returns a function that removes the listener.
export type OnEnd = (listener: EndListener) => () => void;

// The end of a connection or of a service, for the work that is in progress.
// Listeners are called synchronously and, unlike those of a promise, can leave.
export default class EndEvent {
  private _listeners: Set<EndListener> = new Set();
  private _error: Error | undefined;

  get size(): number {
    return this._listeners.size;
  }

  // A listener that comes after the end is called at once.
  readonly on: OnEnd = listener => {
    if (this._error) {
      listener(this._error);
      return () => undefined;
    }

    this._listeners.add(listener);
    return () => {
      this._listeners.delete(listener);
    };
  };

  emit(error: Error) {
    if (this._error) {
      return;
    }

    this._error = error;
    const listeners = Array.from(this._listeners);
    this._listeners.clear();
    // A listener that throws does not keep the next ones from running: the
    // first exception is thrown once every listener ran.
    const failures: unknown[] = [];
    listeners.forEach(listener => {
      try {
        listener(error);
      } catch (failure) {
        failures.push(failure);
      }
    });
    if (failures.length > 0) {
      throw failures[0];
    }
  }
}

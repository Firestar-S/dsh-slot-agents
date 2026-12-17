/** Serialize async mutations; a rejected task does not poison the queue. */
export function createSerialQueue() {
  let tail = Promise.resolve();
  return fn => {
    const run = tail.then(fn, fn);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
}

/** Calls made while one is pending get its promise, instead of running again. */
export const once = <T>(run: () => Promise<T>) => {
  let pending: Promise<T> | undefined;
  return () =>
    (pending ??= run().finally(() => {
      pending = undefined;
    }));
};

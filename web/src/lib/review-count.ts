/** The live queue's undecided count, published by live Review for the rail badge. Null until known. */
let count: number | null = null;
const listeners = new Set<() => void>();
export const setLiveReviewCount = (next: number | null) => {
  if (next === count) return;
  count = next;
  listeners.forEach((notify) => notify());
};
export const subscribeLiveReviewCount = (notify: () => void) => {
  listeners.add(notify);
  return () => void listeners.delete(notify);
};
export const getLiveReviewCount = () => count;

// Keep sync writes and bulk read updates from overwriting each other.
let pending = Promise.resolve();

export function withArticleCacheLock(operation) {
  if (navigator.locks) {
    return navigator.locks.request("rssflux-article-cache", operation);
  }

  const result = pending.then(operation);
  pending = result.catch(() => {});
  return result;
}

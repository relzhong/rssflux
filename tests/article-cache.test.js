import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { api, storage, settings } = vi.hoisted(() => ({
  api: {
    getFeeds: vi.fn(),
    getCategories: vi.fn(),
    getEntriesPage: vi.fn(),
    markFeedsAsRead: vi.fn(),
  },
  storage: {
    getFeeds: vi.fn(),
    addFeeds: vi.fn(),
    addCategory: vi.fn(),
    deleteAllFeeds: vi.fn(),
    deleteAllCategory: vi.fn(),
    deleteArticlesByFeedId: vi.fn(),
    getLastSyncTime: vi.fn(),
    setLastSyncTime: vi.fn(),
    getHistorySyncProgress: vi.fn(),
    saveHistorySyncProgress: vi.fn(),
    saveHistoryPage: vi.fn(),
    applyArticleChanges: vi.fn(),
    getArticlesCount: vi.fn(),
    getArticlesByPage: vi.fn(),
    getUnreadCount: vi.fn(),
    getStarredCount: vi.fn(),
    markUnreadArticlesAsRead: vi.fn(),
  },
  settings: { showHiddenFeeds: false },
}));

vi.mock("../src/api/miniflux", () => ({ default: api }));
vi.mock("../src/db/storage", () => storage);
vi.mock("../src/stores/settingsStore", () => ({
  settingsState: { get: () => settings },
}));
vi.mock("../src/stores/feedsStore.js", async () => {
  const { atom } = await import("nanostores");
  return { starredCounts: atom({}), unreadCounts: atom({}) };
});

const oldWatermark = new Date("2026-12-01T00:00:00Z");
const syncStarted = new Date("2026-12-01T01:00:00Z");

beforeEach(() => {
  vi.stubGlobal("navigator", { onLine: true });
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(syncStarted);
  api.getFeeds.mockResolvedValue([]);
  api.getCategories.mockResolvedValue([]);
  storage.getFeeds.mockResolvedValue([]);
  storage.getLastSyncTime.mockReturnValue(oldWatermark);
  settings.showHiddenFeeds = false;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("article sync", () => {
  it("keeps the previous checkpoint when a later page fails", async () => {
    const failed = new Error("network disconnected");
    storage.getHistorySyncProgress.mockResolvedValue({ complete: true });
    api.getEntriesPage
      .mockResolvedValueOnce({ entries: [{ id: 20, status: "read" }] })
      .mockRejectedValueOnce(failed);

    const { sync, error } = await import("../src/stores/syncStore");
    await sync();

    expect(api.getEntriesPage.mock.calls.map(([query]) => query)).toEqual([
      { limit: 200, changed_after: 1796083198 },
      {
        limit: 200,
        changed_after: 1796083198,
        before_entry_id: 20,
      },
    ]);
    expect(storage.setLastSyncTime).not.toHaveBeenCalled();
    expect(error.get()).toBe(failed);
  });

  it("resumes old-cache history backfill and replays changes before saving the checkpoint", async () => {
    storage.getHistorySyncProgress.mockResolvedValue({
      startedAt: oldWatermark.toISOString(),
      beforeId: 20,
    });
    api.getEntriesPage
      .mockResolvedValueOnce({
        entries: [{ id: 12, status: "read", starred: false }],
      })
      .mockResolvedValueOnce({ entries: [] })
      .mockResolvedValueOnce({ entries: [{ id: 21, status: "unread" }] })
      .mockResolvedValueOnce({ entries: [] });

    const { sync } = await import("../src/stores/syncStore");
    await sync();

    expect(
      api.getEntriesPage.mock.calls.map(([query]) => [
        query.before_entry_id,
        query.changed_after,
      ]),
    ).toEqual([
      [20, undefined],
      [12, undefined],
      [undefined, 1796083198],
      [21, 1796083198],
    ]);
    expect(storage.saveHistoryPage).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 12, status: "read", starred: 0 })],
      { startedAt: oldWatermark.toISOString(), beforeId: 12 },
    );
    expect(storage.applyArticleChanges).toHaveBeenCalledWith([
      expect.objectContaining({ id: 21 }),
    ]);
    expect(storage.setLastSyncTime).toHaveBeenCalledWith(syncStarted);
  });
});

describe("bulk mark as read", () => {
  it("preserves hidden feeds and updates only successful feeds when a category request partly fails", async () => {
    storage.getFeeds.mockResolvedValue([
      { id: 1, categoryId: 9, hide_globally: false },
      { id: 2, categoryId: 9, hide_globally: true },
      { id: 3, categoryId: 9, hide_globally: false },
      { id: 4, categoryId: 10, hide_globally: false },
    ]);
    storage.markUnreadArticlesAsRead.mockResolvedValue(new Set([1]));
    storage.getUnreadCount.mockResolvedValue(0);
    api.markFeedsAsRead.mockResolvedValue({
      succeededFeedIds: [1],
      failures: [new Error("network disconnected")],
    });

    const { markAllAsRead, filteredArticles, markingAllAsRead } =
      await import("../src/stores/articlesStore");
    const { unreadCounts } = await import("../src/stores/feedsStore.js");
    const unread = [1, 2, 3, 4].map((id) => ({
      id,
      feedId: id,
      status: "unread",
    }));
    filteredArticles.set(unread);
    unreadCounts.set({ 1: 5, 2: 6, 3: 7, 4: 8 });

    await expect(markAllAsRead("category", "9")).rejects.toThrow(
      "Could not mark all selected feeds as read",
    );

    expect(api.markFeedsAsRead).toHaveBeenCalledWith([1, 3]);
    expect(storage.markUnreadArticlesAsRead).toHaveBeenCalledWith(
      [1],
      syncStarted.getTime(),
    );
    expect(filteredArticles.get().map(({ status }) => status)).toEqual([
      "read",
      "unread",
      "unread",
      "unread",
    ]);
    expect(unreadCounts.get()).toEqual({ 1: 0, 2: 6, 3: 7, 4: 8 });
    expect(markingAllAsRead.get()).toBe(false);
  });
});

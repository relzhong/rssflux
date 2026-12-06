import { atom } from "nanostores";
import minifluxAPI from "../api/miniflux";
import {
  getFeeds,
  applyArticleChanges,
  getHistorySyncProgress,
  saveHistorySyncProgress,
  saveHistoryPage,
  deleteArticlesByFeedId,
  getLastSyncTime,
  setLastSyncTime,
  addFeeds,
  addCategory,
  deleteAllFeeds,
  deleteAllCategory,
} from "../db/storage";
import { settingsState } from "./settingsStore";
import { withArticleCacheLock } from "../db/articleCacheLock";

// 在线状态
export const isOnline = atom(navigator.onLine);
// 同步状态
export const isSyncing = atom(false);
export const lastSync = atom(null);
// 错误信息
export const error = atom(null);

// 全局定时器变量
let syncInterval = null;

const ENTRY_PAGE_SIZE = 200;
const SYNC_OVERLAP_SECONDS = 2;

// 监听在线状态
if (typeof window !== "undefined") {
  window.addEventListener("online", () => isOnline.set(true));
  window.addEventListener("offline", () => isOnline.set(false));
}

// 从miniflux同步订阅源并保存到数据库
async function syncFeeds() {
  try {
    // 获取服务器上的所有订阅源和分类
    const [serverFeeds, serverCategories] = await Promise.all([
      minifluxAPI.getFeeds(),
      minifluxAPI.getCategories(),
    ]);

    // 获取本地数据库中的所有订阅源
    const localFeeds = await getFeeds();

    // 找出需要删除的订阅源（在本地存在但服务器上已不存在）
    const serverFeedIds = new Set(serverFeeds.map((feed) => feed.id));
    const feedsToDelete = localFeeds.filter(
      (feed) => !serverFeedIds.has(feed.id),
    );

    // 删除该订阅源的所有文章
    for (const feed of feedsToDelete) {
      await deleteArticlesByFeedId(feed.id);
    }

    // 清空本地订阅源和分类数据
    await Promise.all([deleteAllFeeds(), deleteAllCategory()]);

    // 同步分类数据
    for (const category of serverCategories) {
      await addCategory({
        id: category.id,
        title: category.title,
      });
    }

    await addFeeds(
      serverFeeds.map((feed) => ({
        id: feed.id,
        title: feed.title,
        url: feed.feed_url,
        site_url: feed.site_url,
        crawler: feed.crawler,
        hide_globally: feed.hide_globally,
        categoryId: feed.category.id,
        parsing_error_count: feed.parsing_error_count,
        scraper_rules: feed.scraper_rules,
        keeplist_rules: feed.keeplist_rules,
        blocklist_rules: feed.blocklist_rules,
        rewrite_rules: feed.rewrite_rules,
      })),
    );
  } catch (error) {
    console.error("同步订阅源失败:", error);
    throw error;
  }
}

// 文章映射逻辑
const mapEntryToArticle = (entry) => ({
  id: entry.id,
  feedId: entry.feed?.id,
  title: entry.title,
  author: entry.author,
  url: entry.url,
  content: entry.content,
  status: entry.status,
  starred: entry.starred ? 1 : 0,
  published_at: entry.published_at,
  created_at: entry.created_at,
  reading_time: entry.reading_time,
  enclosures: entry.enclosures || [],
});

// Use an entry ID cursor so inserts and status changes cannot shift later pages.
async function pullEntries(params, history) {
  let beforeId = history?.beforeId;
  while (true) {
    const { entries } = await minifluxAPI.getEntriesPage({
      limit: ENTRY_PAGE_SIZE,
      ...params,
      ...(beforeId === undefined ? {} : { before_entry_id: beforeId }),
    });
    if (entries.length === 0) return;

    const nextId = Math.min(...entries.map(({ id }) => id));
    if (
      !Number.isSafeInteger(nextId) ||
      nextId <= 0 ||
      (beforeId !== undefined && nextId >= beforeId)
    ) {
      throw new Error("Miniflux entry cursor did not advance");
    }

    const articles = entries.map(mapEntryToArticle);
    if (history) {
      await saveHistoryPage(articles, { ...history, beforeId: nextId });
      history.beforeId = nextId;
    } else {
      await applyArticleChanges(articles);
    }
    beforeId = nextId;
  }
}

function getChangedAfter(time) {
  return Math.floor(new Date(time).getTime() / 1000) - SYNC_OVERLAP_SECONDS;
}

async function syncEntries(startedAt) {
  const lastSyncTime = getLastSyncTime();
  const progress = await getHistorySyncProgress();

  if (progress?.complete) {
    await pullEntries({
      changed_after: getChangedAfter(lastSyncTime || progress.startedAt),
    });
    return;
  }

  // Existing caches contain unread and starred entries. Fill in retained read history.
  const history = progress ?? {
    startedAt: (lastSyncTime || startedAt).toISOString(),
  };
  if (!progress) await saveHistorySyncProgress(history);
  if (!history.replayingChanges) {
    await pullEntries({ status: ["read", "unread"] }, history);
    history.replayingChanges = true;
    await saveHistorySyncProgress(history);
  }

  await pullEntries({ changed_after: getChangedAfter(history.startedAt) });
  await saveHistorySyncProgress({
    complete: true,
    startedAt: history.startedAt,
  });
}

// 执行完整同步
export async function sync() {
  // 如果网络不在线或正在同步，则不执行同步
  if (!isOnline.get() || isSyncing.get()) return;

  // 设置同步状态为正在同步
  isSyncing.set(true);
  error.set(null);
  console.log("执行同步");

  try {
    await withArticleCacheLock(async () => {
      if (!isOnline.get()) return;
      const startedAt = new Date();
      await syncFeeds();
      await syncEntries(startedAt);
      setLastSyncTime(startedAt);
      lastSync.set(startedAt);
    });
  } catch (err) {
    error.set(err);
  } finally {
    // 设置同步状态为未同步
    isSyncing.set(false);
  }
}

// 重置同步定时器
function resetSyncInterval() {
  if (syncInterval) {
    clearInterval(syncInterval);
    console.log("清除同步定时器");
    syncInterval = null;
  }

  const interval = parseInt(settingsState.get().syncInterval);

  // 如果设置为0或无效值，则不启动自动同步
  if (!interval) return;

  syncInterval = setInterval(performSync, interval * 60 * 1000);
  console.log("启动后台刷新，间隔：", interval, "分钟");
}

// 启动自动同步
export function startAutoSync() {
  if (typeof window === "undefined") return;

  // 执行初始同步
  performSync();

  // 设置定时器
  resetSyncInterval();

  // 添加清理函数
  window.addEventListener("beforeunload", stopAutoSync);
}

// 停止自动同步
export function stopAutoSync() {
  if (syncInterval) {
    clearInterval(syncInterval);
    syncInterval = null;
  }
  window.removeEventListener("beforeunload", stopAutoSync);
}

async function performSync() {
  if (!isOnline.get() || isSyncing.get()) return;

  try {
    const lastSyncTime = getLastSyncTime();
    const now = new Date();
    const interval = parseInt(settingsState.get().syncInterval);

    if (!interval) {
      return;
    }

    if (!lastSyncTime || now - lastSyncTime > interval * 60 * 1000) {
      await sync();
    }
  } catch (error) {
    console.error("自动同步失败:", error);
    error.set(error);
  }
}

// 手动强制同步,由侧边栏刷新按钮触发
export async function forceSync() {
  if (isOnline.get() && !isSyncing.get()) {
    try {
      await sync();
    } catch (error) {
      console.error("强制同步失败:", error);
    }
  }
}

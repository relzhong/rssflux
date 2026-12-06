import Dexie from "dexie";

// 创建数据库
const db = new Dexie("minifluxReader");

// 创建表及索引
db.version(11).stores({
  articles:
    "id, feedId, status, starred, created_at, [status+feedId], [starred+feedId]",
  categories: "id, title",
  feeds: "id, url",
  feedIcons: "feedId",
});

db.version(12).stores({
  articles:
    "id, feedId, status, starred, created_at, published_at, [status+feedId], [starred+feedId]",
  syncMetadata: "",
});

db.open().catch((err) => {
  console.error("打开数据库失败:", err);
  // 如果是版本升级错误，尝试删除数据库并重新创建
  if (err.name === "VersionError" || err.name === "UpgradeError") {
    return db.delete().then(() => {
      console.log("数据库已重置");
      window.location.reload(); // 刷新页面重新初始化数据库
    });
  }
});

// 添加订阅源
async function addFeeds(feeds) {
  return db.feeds.bulkPut(feeds);
}

// 获取所有订阅源
async function getFeeds() {
  return db.feeds.toArray();
}

// 清空全部订阅源
async function deleteAllFeeds() {
  return db.feeds.clear();
}

// 删除指定的订阅源
async function deleteFeed(feedId) {
  return db.feeds.delete(feedId);
}

// 删除指定的订阅源图标
async function deleteFeedIcon(feedId) {
  return db.feedIcons.delete(feedId);
}

// 添加分类
async function addCategory(category) {
  return db.categories.put(category);
}

// 获取所有分类
async function getCategories() {
  return db.categories.toArray();
}

// 删除分类
async function deleteAllCategory() {
  return db.categories.clear();
}

// 删除单个分类
async function deleteCategory(categoryId) {
  return db.categories.delete(categoryId);
}

// 更新分类
async function updateCategory(categoryId, title) {
  return db.categories.update(categoryId, { title });
}

// 存储上次同步时间
function setLastSyncTime(time) {
  localStorage.setItem("lastSyncTime", time.toISOString());
}

// 获取上次同步时间
function getLastSyncTime() {
  const time = localStorage.getItem("lastSyncTime");
  return time ? new Date(time) : null;
}

// 批量添加文章
async function addArticles(articles) {
  return db.articles.bulkPut(articles);
}

function getHistorySyncProgress() {
  return db.syncMetadata.get("history");
}

function saveHistorySyncProgress(progress) {
  return db.syncMetadata.put(progress, "history");
}

async function saveHistoryPage(articles, progress) {
  await db.transaction("rw", db.articles, db.syncMetadata, async () => {
    await addArticles(articles);
    await saveHistorySyncProgress(progress);
  });
}

async function applyArticleChanges(articles) {
  const updated = articles.filter((article) => article.status !== "removed");
  const removedIds = articles
    .filter((article) => article.status === "removed")
    .map((article) => article.id);

  await db.transaction("rw", db.articles, async () => {
    if (updated.length) await addArticles(updated);
    if (removedIds.length) await db.articles.bulkDelete(removedIds);
  });
}

async function markUnreadArticlesAsRead(feedIds, publishedBefore) {
  const changedIds = new Set();
  await db.articles
    .where(["status", "feedId"])
    .anyOf(feedIds.map((id) => ["unread", id]))
    .and(
      (article) =>
        publishedBefore === undefined ||
        Date.parse(article.published_at) < publishedBefore,
    )
    .modify((article) => {
      article.status = "read";
      changedIds.add(article.id);
    });
  return changedIds;
}

// 删除指定源的全部文章
async function deleteArticlesByFeedId(feedId) {
  return db.articles.where("feedId").equals(feedId).delete();
}

// 获取订阅源未读文章数量
async function getUnreadCount(feedId) {
  return db.articles
    .where(["status", "feedId"])
    .equals(["unread", feedId])
    .count();
}

// 获取订阅源收藏文章数量
async function getStarredCount(feedId) {
  return db.articles.where(["starred", "feedId"]).equals([1, feedId]).count();
}

// 获取文章总数
async function getArticlesCount(feedIds, filter = "all") {
  if (filter === "unread") {
    return db.articles
      .where(["status", "feedId"])
      .anyOf(feedIds.map((id) => ["unread", id]))
      .count();
  }
  if (filter === "starred") {
    return db.articles
      .where(["starred", "feedId"])
      .anyOf(feedIds.map((id) => [1, id]))
      .count();
  }
  const [total, removed] = await Promise.all([
    db.articles.where("feedId").anyOf(feedIds).count(),
    db.articles
      .where(["status", "feedId"])
      .anyOf(feedIds.map((id) => ["removed", id]))
      .count(),
  ]);
  return total - removed;
}

// 分页获取文章
async function getArticlesByPage(
  feedIds,
  filter = "all",
  page = 1,
  pageSize = 30,
  sortDirection = "desc",
  sortField = "published_at",
) {
  const offset = (page - 1) * pageSize;

  if (feedIds.length === 0) return [];

  const targetFeedIds = new Set(feedIds);
  const orderedArticles = db.articles.orderBy(sortField);
  if (sortDirection === "desc") orderedArticles.reverse();

  return orderedArticles
    .filter((article) => {
      if (!targetFeedIds.has(article.feedId)) return false;
      if (filter === "unread") return article.status === "unread";
      if (filter === "starred") return article.starred === 1;
      return article.status !== "removed";
    })
    .offset(offset)
    .limit(pageSize)
    .toArray();
}

// 获取文章详情
async function getArticleById(id) {
  const article = await db.articles.get(parseInt(id));

  if (!article) {
    return null;
  }

  // 获取文章对应的订阅源
  const feed = await db.feeds.get(article.feedId);

  return {
    ...article,
    feed: feed,
  };
}

async function searchArticles(
  keyword,
  showHiddenFeeds = false,
  sortField = "published_at",
) {
  try {
    // 获取可见的订阅源ID
    const feeds = await db.feeds.toArray();
    const visibleFeedIds = feeds
      .filter((feed) => showHiddenFeeds || !feed.hide_globally)
      .map((feed) => feed.id);

    const articles = await db.articles
      .where("feedId")
      .anyOf(visibleFeedIds)
      .filter(
        (article) =>
          article.title &&
          article.title.toLowerCase().includes(keyword.toLowerCase()),
      )
      .sortBy(sortField);

    return articles.reverse();
  } catch (error) {
    console.error("搜索文章失败:", error);
    throw error;
  }
}

// 获取订阅源图标
async function getFeedIcon(feedId) {
  return db.feedIcons.get(feedId);
}

// 存储订阅源图标
async function setFeedIcon(feedIcon) {
  return db.feedIcons.put({
    ...feedIcon,
    updated_at: new Date().toISOString(),
  });
}

export {
  addFeeds,
  getFeeds,
  deleteAllFeeds,
  deleteFeed,
  deleteFeedIcon,
  addCategory,
  getCategories,
  deleteAllCategory,
  deleteCategory,
  updateCategory,
  setLastSyncTime,
  getLastSyncTime,
  addArticles,
  getHistorySyncProgress,
  saveHistorySyncProgress,
  saveHistoryPage,
  applyArticleChanges,
  markUnreadArticlesAsRead,
  deleteArticlesByFeedId,
  getUnreadCount,
  getStarredCount,
  getArticlesCount,
  getArticlesByPage,
  getArticleById,
  searchArticles,
  getFeedIcon,
  setFeedIcon,
};

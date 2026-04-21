/** chrome.storage.local key — shared by content / popup */
export const FULL_CRAWL_PROGRESS_STORAGE_KEY = "sellingCoachFullCrawlProgress";

export type FullCrawlProgressState = {
  utcDate: string;
  pathname: string;
  nextCategoryIndex: number;
  nextKeywordIndex: number;
};

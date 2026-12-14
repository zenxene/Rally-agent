// Feed 引擎入口：宿主只从这里拿引擎与数据源插件，不深入内部文件。
export * from "./types.ts";
export * from "./store.ts";
export * from "./dedup.ts";
export * from "./pipeline.ts";
export { rssSource, parseFeedXml } from "./sources/rss.ts";
export { githubReleasesSource } from "./sources/github.ts";
export { topicSource, extractBriefKeywords, type TopicSourceOptions } from "./sources/topic.ts";

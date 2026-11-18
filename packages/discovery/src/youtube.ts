import type { FeedCandidate, SourceFeedProvider } from "./types.js";

export interface YouTubeProviderOptions {
  apiKey: string;
  /** Search queries to watch, e.g. "GTA 6". */
  queries: string[];
  /** Max results pulled per query. */
  limit?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * YouTube source feed via the Data API v3 (API key). Per query, searches the most-
 * viewed recent uploads, then fetches their stats so velocity ranks by real view
 * counts. yt-dlp ingests the watch URLs.
 *
 * Uses a little quota (search = 100 units + a videos.list), so keep the query list
 * short. Returns [] on any error so one bad query never sinks the poll.
 */
export class YouTubeProvider implements SourceFeedProvider {
  readonly platform = "youtube";

  constructor(private readonly opts: YouTubeProviderOptions) {}

  private async api<T>(path: string): Promise<T> {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetch(`https://www.googleapis.com/youtube/v3/${path}${sep}key=${this.opts.apiKey}`);
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`YouTube API ${path.split("?")[0]} failed (${res.status}): ${detail.slice(0, 160)}`);
    }
    return (await res.json()) as T;
  }

  async fetchTrending(): Promise<FeedCandidate[]> {
    const limit = Math.min(this.opts.limit ?? 25, 50);
    const publishedAfter = new Date(Date.now() - DAY_MS).toISOString();
    const out: FeedCandidate[] = [];
    for (const q of this.opts.queries) {
      const search = await this.api<{ items: Array<{ id: { videoId?: string } }> }>(
        `search?part=snippet&type=video&order=viewCount&maxResults=${limit}` +
          `&publishedAfter=${encodeURIComponent(publishedAfter)}&q=${encodeURIComponent(q)}`,
      );
      const ids = search.items.map((i) => i.id?.videoId).filter((v): v is string => !!v);
      if (ids.length === 0) continue;
      const details = await this.api<{
        items: Array<{
          id: string;
          snippet: { title: string; channelTitle: string; publishedAt: string; thumbnails?: { medium?: { url: string } } };
          statistics?: { viewCount?: string; commentCount?: string };
        }>;
      }>(`videos?part=snippet,statistics&id=${ids.join(",")}`);
      for (const v of details.items) {
        out.push({
          platform: "youtube",
          externalId: v.id,
          url: `https://www.youtube.com/watch?v=${v.id}`,
          permalink: `https://www.youtube.com/watch?v=${v.id}`,
          title: v.snippet.title,
          thumbnailUrl: v.snippet.thumbnails?.medium?.url,
          author: v.snippet.channelTitle,
          source: q,
          mediaType: "youtube",
          sourceCreatedAt: new Date(v.snippet.publishedAt),
          score: Number(v.statistics?.viewCount ?? 0),
          comments: Number(v.statistics?.commentCount ?? 0),
        });
      }
    }
    return out;
  }
}

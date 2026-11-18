import type { FeedCandidate, SourceFeedProvider } from "./types.js";

export interface TwitchProviderOptions {
  clientId: string;
  clientSecret: string;
  /** Category/game names to watch (resolved to ids each poll), e.g. "Grand Theft Auto VI". */
  games: string[];
  /** Max clips pulled per game. */
  limit?: number;
}

interface TwitchClip {
  id: string;
  url: string;
  title: string;
  thumbnail_url: string;
  broadcaster_name: string;
  view_count: number;
  created_at: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Twitch source feed. App-only OAuth (client_credentials). Resolves each watched
 * game NAME to its Twitch id, then pulls that category's top CLIPS from the last
 * 24h — the viral moments, already ranked by views. yt-dlp ingests the clip URL.
 *
 * Graceful before launch: a game not yet on Twitch resolves to no id and is
 * simply skipped, so this can be configured ahead of a release with no errors.
 */
export class TwitchProvider implements SourceFeedProvider {
  readonly platform = "twitch";
  private token: string | null = null;
  private tokenExpiry = 0;

  constructor(private readonly opts: TwitchProviderOptions) {}

  private async getToken(): Promise<string> {
    if (this.token && Date.now() < this.tokenExpiry) return this.token;
    const res = await fetch("https://id.twitch.tv/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.opts.clientId,
        client_secret: this.opts.clientSecret,
        grant_type: "client_credentials",
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Twitch auth failed (${res.status}): ${detail.slice(0, 200)}`);
    }
    const json = (await res.json()) as { access_token: string; expires_in: number };
    this.token = json.access_token;
    // Refresh a minute early so a poll never races the expiry.
    this.tokenExpiry = Date.now() + (json.expires_in - 60) * 1000;
    return this.token;
  }

  private async api<T>(path: string): Promise<T> {
    const token = await this.getToken();
    const res = await fetch(`https://api.twitch.tv/helix/${path}`, {
      headers: { "Client-Id": this.opts.clientId, Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Twitch API ${path.split("?")[0]} failed (${res.status}): ${detail.slice(0, 160)}`);
    }
    return (await res.json()) as T;
  }

  private async gameId(name: string): Promise<string | null> {
    const json = await this.api<{ data: Array<{ id: string; name: string }> }>(
      `games?name=${encodeURIComponent(name)}`,
    );
    return json.data[0]?.id ?? null;
  }

  async fetchTrending(): Promise<FeedCandidate[]> {
    const limit = Math.min(this.opts.limit ?? 30, 100);
    const startedAt = new Date(Date.now() - DAY_MS).toISOString();
    const out: FeedCandidate[] = [];
    for (const game of this.opts.games) {
      const id = await this.gameId(game);
      if (!id) continue; // not on Twitch yet (e.g. pre-launch) — skip, no error
      const json = await this.api<{ data: TwitchClip[] }>(
        `clips?game_id=${id}&first=${limit}&started_at=${encodeURIComponent(startedAt)}`,
      );
      for (const c of json.data) {
        out.push({
          platform: "twitch",
          externalId: c.id,
          url: c.url,
          permalink: c.url,
          title: c.title || "Twitch clip",
          // Twitch thumbnail urls carry {width}x{height} placeholders; fill them.
          thumbnailUrl: c.thumbnail_url?.replace("%{width}", "480").replace("%{height}", "272").replace("{width}", "480").replace("{height}", "272"),
          author: c.broadcaster_name,
          source: game,
          mediaType: "twitch_clip",
          sourceCreatedAt: new Date(c.created_at),
          score: c.view_count,
          comments: 0,
        });
      }
    }
    return out;
  }
}

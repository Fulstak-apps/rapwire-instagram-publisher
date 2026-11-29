// Give each Reel enough time to collect watches, saves, and comments before
// the next one replaces it in followers' feeds. Ten posts is a ceiling, not
// a target; the six-hour story hold may make a quieter day intentionally.
export const FEED_INTERVAL_MS = 90 * 60_000;
// Threads video delivery follows the same editorial rhythm as Instagram.
export const THREADS_PUBLISH_INTERVAL_MS = FEED_INTERVAL_MS;
export const THREADS_INTERVAL_MS = 60_000;
// Facebook Page delivery is independently paced. It is not governed by the
// Instagram Content Publishing quota, so it can publish the ready video lane
// more frequently without holding up either Instagram or Threads.
export const FACEBOOK_INTERVAL_MS = 5 * 60_000;
// Meta is currently reporting a 100-post rolling allowance. Keep a substantial
// safety buffer while avoiding the old 32-post ceiling that could leave an
// otherwise healthy publisher idle for half a day.
export const DAILY_INSTAGRAM_CAP = 12;
export const STORY_MAX_AGE_MS = 24 * 60 * 60_000;

// Some editorial carousel records use `story` for a JSON source manifest,
// not an Instagram Story image. Only reserve capacity for an actual video or
// a supported image asset so stale manifests cannot monopolize the Story lane.
export function hasPublishableStoryAsset(item = {}) {
  if (item.content_type === 'video') return Boolean(item.video || item.video_url);
  if (/^https?:\/\//i.test(String(item.story_media_url || ''))) return true;
  return /\.(?:jpe?g|png|gif|webp|heic|avif)$/i.test(String(item.story || ''));
}

export function isCurrentStoryCandidate(item = {}, now = Date.now()) {
  const publishedAt = Date.parse(item.published_at || item.instagram_published_at || '');
  // Undated records predate the timestamp field; retain their resumability.
  if (!Number.isFinite(publishedAt)) return true;
  return publishedAt <= now && now - publishedAt <= STORY_MAX_AGE_MS;
}

// A time-limited, explicitly requested recovery pair is not a general cap reset.
// Keep two unused platform slots and require a fresh successful quota read.
export function recoveryPolicy(records, { authorization = {}, quota = {}, lastFeedPublishedAt, now = Date.now() } = {}) {
  const item = records.find(record => record.id === authorization.item_id);
  const checked = Date.parse(quota.checked_at || '');
  const authorized = Date.parse(authorization.authorized_at || '');
  const expires = Date.parse(authorization.expires_at || '');
  const limit = Number(quota.effective_total || quota.total);
  const usage = Number(quota.usage);
  const normal = publicationPolicy(records, {quota, lastFeedPublishedAt, now});
  const remaining = limit - Math.max(usage, normal.instagram_usage);
  const valid = authorization.mode === 'one-feed-and-story' && item
    && authorized <= now && expires > now && expires - authorized <= 3600000
    && checked <= now && now - checked < 5 * 60_000 && quota.blocked === false
    && Number.isFinite(remaining) && limit > 0;
  return {
    item_id: valid ? item.id : null,
    feed_allowed: Boolean(valid && item.status === 'ready' && !item.instagram_media_id
      && now >= (Date.parse(normal.next_feed_eligible_at || '') || 0) && remaining >= 4),
    story_allowed: Boolean(valid && item.status === 'published' && item.instagram_media_id
      && !item.instagram_story_media_id && item.instagram_story_status !== 'published' && remaining >= 3)
  };
}

// Cadence is measured from confirmed publication, not scheduler wakeups.
// Count feed and Stories together and reserve room for outstanding Stories.
export function publicationPolicy(records, { quota = {}, lastFeedPublishedAt, policyStartedAt, includeStories = true, now = Date.now() } = {}) {
  // Meta's API quota is a separate, much larger allowance. Do not let posts
  // made before this editorial policy existed exhaust the new 10-per-day
  // pacing budget and create an artificial 24-hour silence after an upgrade.
  const started = Date.parse(policyStartedAt || '') || 0;
  const cutoff = Math.max(now - 86400000, started);
  const published = new Set();
  const publicationTimes = new Map();
  const pendingStories = new Set();
  let lastFeed = Date.parse(lastFeedPublishedAt || '') || 0;
  for (const item of records) {
    if (item.instagram_media_id) {
      const time = Date.parse(item.published_at || item.instagram_published_at || '') || 0;
      lastFeed = Math.max(lastFeed, time);
      if (time > cutoff) {
        published.add(item.instagram_media_id);
        publicationTimes.set(item.instagram_media_id, time);
      }
      if (includeStories && item.status === 'published' && hasPublishableStoryAsset(item) && isCurrentStoryCandidate(item, now)
        && !item.instagram_story_media_id && item.instagram_story_status !== 'published'
        && !item.instagram_story_reconcile_required
        && !(Date.parse(item.instagram_story_retry_at || '') > now)) pendingStories.add(item.instagram_media_id);
    }
    if (item.instagram_story_media_id) {
      const storyTime = Date.parse(item.instagram_story_published_at || '') || 0;
      if (storyTime > cutoff) {
        published.add(item.instagram_story_media_id);
        publicationTimes.set(item.instagram_story_media_id, storyTime);
      }
    }
  }
  const platformLimit = Number(quota.effective_total || quota.total);
  const cap = Number.isFinite(platformLimit) && platformLimit > 0 ? Math.min(DAILY_INSTAGRAM_CAP, Math.floor(platformLimit * 0.8)) : DAILY_INSTAGRAM_CAP;
  const usage = published.size;
  const remaining = Math.max(0, cap - usage);
  const nextFeed = lastFeed ? lastFeed + FEED_INTERVAL_MS : 0;
  // When the editorial rolling-day budget is full, cadence alone is not a
  // meaningful retry time. Surface the first exact moment a confirmed
  // publication ages out so the watchdog can distinguish a real outage from
  // an intentional safety hold.
  const oldestBudgetPublication = [...publicationTimes.values()].sort((a, b) => a - b)[0] || 0;
  const nextBudget = remaining > 0 || !oldestBudgetPublication ? 0 : oldestBudgetPublication + 86400000;
  const nextEligible = Math.max(nextFeed, nextBudget);
  // The publisher can finish only one older Story per run. Reserving every
  // historical candidate creates an impossible requirement after downtime.
  const reservedStorySlots = Math.min(1, pendingStories.size);
  // A fresh Reel's Story is optional when the rolling budget has one slot
  // left.  Reserving that future Story as mandatory can leave a valid ready
  // Reel idle for many hours even though Meta still permits a publication.
  // Always reserve an *existing* unfinished Story first; a later slot can
  // carry the new Reel's Story.
  const neededForFeed = 1 + reservedStorySlots;
  return {
    feed_interval_minutes: FEED_INTERVAL_MS / 60000,
    instagram_daily_cap: cap,
    instagram_usage: usage,
    platform_quota_usage: Number(quota.usage) || 0,
    instagram_remaining: remaining,
    reserved_story_slots: reservedStorySlots,
    next_feed_eligible_at: nextEligible ? new Date(nextEligible).toISOString() : null,
    next_budget_eligible_at: nextBudget ? new Date(nextBudget).toISOString() : null,
    feed_allowed: now >= nextEligible && remaining >= neededForFeed,
    story_allowed: remaining > 0
  };
}

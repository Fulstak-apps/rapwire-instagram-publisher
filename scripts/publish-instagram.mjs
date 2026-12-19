import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { advanceContainer } from "./container-state.mjs";
import { captionIsBound } from "./video-caption.mjs";
import { publicationPolicy, recoveryPolicy, hasPublishableStoryAsset, isCurrentStoryCandidate, FEED_INTERVAL_MS, THREADS_INTERVAL_MS, THREADS_PUBLISH_INTERVAL_MS, FACEBOOK_INTERVAL_MS } from "./publication-policy.mjs";
import { fitInstagramCaption } from "./instagram-caption.mjs";
import { carouselEditorialIssues } from "./carousel-editorial-contract.mjs";
import { isRecentStoryDuplicate } from "./content-pacing.mjs";
import { captionLooksLikeFilePath, resolveCaptionFileContents } from "./caption-file-guard.mjs";

const instagramToken = process.env.INSTAGRAM_ACCESS_TOKEN;
let instagramUserId = process.env.INSTAGRAM_USER_ID;
const threadsToken = process.env.THREADS_ACCESS_TOKEN;
const threadsUserId = process.env.THREADS_USER_ID;
const facebookToken = process.env.FACEBOOK_PAGE_ACCESS_TOKEN;
const facebookPageId = process.env.FACEBOOK_PAGE_ID;
const publishInstagramStories = process.env.PUBLISH_INSTAGRAM_STORIES === "true";
const repository = process.env.GITHUB_REPOSITORY;
const refName = process.env.GITHUB_REF_NAME || "main";

if (!repository) throw new Error("Missing GITHUB_REPOSITORY; the publisher cannot build public media URLs");

// Keep the two Meta lanes independent. A revoked Instagram token must not
// prevent a saved Threads video (or a Facebook delivery) from being retried,
// and a Threads credential problem must not strand Instagram. The old startup
// guard threw when either pair was absent, so one broken platform stopped the
// entire loop before it could write a health report.
let instagramAuthAvailable = Boolean(instagramToken && instagramUserId);
let threadsAuthAvailable = Boolean(threadsToken && threadsUserId);
let instagramAuthError = instagramAuthAvailable ? "" : "Instagram credential or user ID is missing";
let threadsAuthError = threadsAuthAvailable ? "" : "Threads credential or user ID is missing";

let instagramBase = "https://graph.instagram.com";
const instagramBusinessBase = "https://graph.facebook.com/v26.0";
const threadsBase = "https://graph.threads.net/v1.0";
const facebookBase = "https://graph.facebook.com/v26.0";
const root = path.resolve(".");
const queueDir = "queue";
const logsDir = "logs";

// Normalize collector media_items into the publisher's ordered slide format.
function carouselSlides(item) {
  if (Array.isArray(item.slides) && item.slides.length) return item.slides.filter(value => typeof value === "string" && value.trim());
  return (Array.isArray(item.media_items) ? item.media_items : [])
    .filter(media => media && media.type === "image" && typeof media.path === "string" && media.path.trim())
    .map(media => media.path);
}
function normalizeCarousel(item) {
  const slides = carouselSlides(item);
  if ((!Array.isArray(item.slides) || !item.slides.length) && slides.length) item.slides = slides;
  return item;
}
const attemptsLog = path.join(logsDir, "publish-attempts.jsonl");
const cooldownPath = path.join(logsDir, "instagram-cooldown.json");
const quotaPath = path.join(logsDir, "instagram-publishing-quota.json");
const threadsQuotaPath = path.join(logsDir, "threads-publishing-quota.json");
const stateReadErrors = [];
const queueReadErrors = [];

// A truncated state file must not take down the whole publisher. Return a
// safe empty value, record the exact file/reason in the health report, and let
// the normal bounded retry path rewrite it on this run.
async function readStateJson(file, fallback, label) {
  try {
    const value = JSON.parse(await fs.readFile(file, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("JSON value is not an object");
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    stateReadErrors.push({ file, id: label, platform: "publisher", status: "failed", reason: "invalid_state_json", error: error.message });
    return fallback;
  }
}

// Invalid legacy queue records are intentionally retained for auditability,
// but logging the same deterministic skip every five minutes made the JSONL
// file grow without bound and eventually competed with video transcodes for
// disk space. Suppress repeated skip/defer events for a short window while
// keeping all failures and successful publications fully recorded.
const noisyAttemptStatuses = new Set(["skipped", "deferred"]);
const recentAttemptKeys = new Set();
const attemptDedupeWindowMs = 6 * 60 * 60_000;
const attemptKey = event => `${event.id || event.file || ""}|${event.platform || ""}|${event.status || ""}|${event.reason || ""}`;
async function loadRecentAttemptKeys() {
  try {
    const text = await fs.readFile(attemptsLog, "utf8");
    for (const line of text.split("\n").slice(-20_000)) {
      try {
        const event = JSON.parse(line);
        if (!noisyAttemptStatuses.has(event.status)) continue;
        if (Date.now() - (Date.parse(event.timestamp || "") || 0) <= attemptDedupeWindowMs) recentAttemptKeys.add(attemptKey(event));
      } catch {
        // Keep one malformed historical line from stopping publication.
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") console.error(`Could not read prior attempt log: ${error.message}`);
  }
}
await loadRecentAttemptKeys();

async function compactAttemptLogIfNeeded() {
  try {
    const stat = await fs.stat(attemptsLog);
    if (stat.size <= 20 * 1024 * 1024) return;
    const text = await fs.readFile(attemptsLog, "utf8");
    const lines = text.split("\n").filter(Boolean).slice(-10_000);
    const temporary = `${attemptsLog}.${process.pid}.tmp`;
    await fs.writeFile(temporary, `${lines.join("\n")}\n`);
    await fs.rename(temporary, attemptsLog);
    console.log(`Compacted publication attempt log to ${lines.length} recent events.`);
  } catch (error) {
    if (error.code !== "ENOENT") console.error(`Could not compact publication attempt log: ${error.message}`);
  }
}

async function verifyInstagramIdentity() {
  let response;
  let payload;
  for (const base of [instagramBase, instagramBusinessBase]) {
    const url = new URL(`${base}/${base === instagramBusinessBase ? instagramUserId : "me"}`);
    url.searchParams.set("fields", "id,username");
    url.searchParams.set("access_token", instagramToken);
    response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    payload = await response.json();
    if (response.ok && !payload.error) {
      instagramBase = base;
      break;
    }
  }
  if (!response.ok || payload.error) throw new Error(`Instagram identity check failed: ${JSON.stringify(payload)}`);
  if (String(payload.username || "").toLowerCase() !== "rapwire247")
    throw new Error(`Instagram token targets @${payload.username || "unknown"}, not @rapwire247`);
  // Instagram Login returns the token's current scoped account ID. It can
  // differ from an older Business/Graph ID saved in GitHub. Always publish
  // through the ID proven by this token instead of trusting stale config.
  instagramUserId = String(payload.id);
}

if (instagramToken && instagramUserId && instagramToken !== "fake") {
  try {
    await verifyInstagramIdentity();
    instagramAuthAvailable = true;
    instagramAuthError = "";
  } catch (error) {
    instagramAuthAvailable = false;
    instagramAuthError = error.message;
    // Treat identity failures as an Instagram-only hold. The publisher still
    // evaluates Threads/Facebook and persists this reason in its health file.
    console.error(`Instagram authentication unavailable; Threads lane remains active: ${error.message}`);
  }
}

let threadsQuota = await readStateJson(threadsQuotaPath, {}, "threads-quota");
let quota = await readStateJson(quotaPath, {}, "instagram-quota");
let cooldown = await readStateJson(cooldownPath, {}, "instagram-cooldown");

// `blocked` used to be set for every quota-read failure, including ordinary
// network timeouts and transient Meta 5xx responses. That stale boolean could
// pause Instagram for an hour even though capacity was available. Keep an
// explicit validity bit so a failed read defers only the affected platform for
// a short retry window, while a confirmed publishing-limit response remains a
// real hold.
const isDefinitiveInstagramQuotaBlock = reason => /2207042|publishing (?:capacity|quota).*exhausted|quota exhausted/i.test(String(reason || ""));
const isDefinitiveThreadsQuotaBlock = reason => /publishing (?:capacity|quota).*exhausted|quota exhausted|threads limited until|rate or publishing limit/i.test(String(reason || ""));
const isInstagramAuthFailure = reason => /error validating access token|invalid oauth access token|session has been invalidated|"code"\s*:\s*190/i.test(String(reason || ""));
// A newly verified credential must immediately invalidate a saved auth-failure
// snapshot. Otherwise its future retry timestamp keeps the upload lane closed
// even though the replacement token has already proven its account identity.
if (instagramAuthAvailable && quota.valid === false && isInstagramAuthFailure(quota.reason)) {
  quota = { ...quota, valid: false, blocked: false, next_check_at: null,
    reason: "Instagram authentication recovered; forcing a fresh publishing-capacity check",
    auth_recovered_at: new Date().toISOString() };
}
if (typeof quota.blocked !== "boolean") quota.blocked = false;
if (typeof threadsQuota.blocked !== "boolean") threadsQuota.blocked = false;
if (quota.blocked === true && quota.reason && !isDefinitiveInstagramQuotaBlock(quota.reason)) {
  quota = { ...quota, blocked: false, valid: false, next_check_at: null, reason: "Cleared a non-definitive legacy quota hold; retrying capacity check" };
}
if (threadsQuota.blocked === true && threadsQuota.reason && !isDefinitiveThreadsQuotaBlock(threadsQuota.reason)) {
  threadsQuota = { ...threadsQuota, blocked: false, valid: false, next_check_at: null, reason: "Cleared a non-definitive legacy quota hold; retrying capacity check" };
}

if (Date.parse(cooldown.until || "") > Date.now()) {
  console.log(`Instagram rate-limit cooldown until ${cooldown.until}; saved uploads retained.`);
}

const runEvents = [];
let instagramSteps = 0;
let threadsSteps = 0;
let instagramLane = "";
let facebookSteps = 0;
const instagramAvailable = () => instagramCycleDue
  && instagramAuthAvailable
  && !(Date.parse(cooldown.until || "") > Date.now())
  && quota.blocked !== true
  && quota.valid !== false;

async function checkInstagramRateLimit(response, payload) {
  if (payload.error?.code === 190 || /(?:error validating access token|session has expired|session has been invalidated)/i.test(String(payload.error?.message || ""))) {
    instagramAuthAvailable = false;
    instagramAuthError = `Instagram authentication failed: ${payload.error?.message || "Meta rejected the access token"}`;
    throw Object.assign(new Error(instagramAuthError), { authFailure: true });
  }
  if (payload.error?.code === 9 && payload.error?.error_subcode === 2207042) {
    quota = { ...quota, valid: true, blocked: true, observed_rejection_at_usage: quota.usage, detected_at: new Date().toISOString(), next_check_at: new Date(Date.now() + 3600000).toISOString(), reason: "Instagram publishing quota exhausted (9/2207042)" };
    await fs.mkdir(logsDir, { recursive: true });
    await fs.writeFile(quotaPath, JSON.stringify(quota, null, 2) + "\n");
    throw Object.assign(new Error(`Instagram publishing quota exhausted; next capacity check ${quota.next_check_at}`), { definitiveRejection: true });
  }
  if (response.status !== 429 && ![4, 17, 32, 613].includes(payload.error?.code)) return;
  const previousRecent = Date.now() - Date.parse(cooldown.detected_at || "") < 24 * 60 * 60_000;
  const strikes = previousRecent ? Number(cooldown.strikes || 0) + 1 : 1;
  const retryAfter = response.headers.get("retry-after");
  const serverDelay = Number.isFinite(Number(retryAfter)) ? Number(retryAfter) * 1000 : Math.max(0, Date.parse(retryAfter) - Date.now()) || 0;
  const delay = Math.max(serverDelay, Math.min(240, 30 * 2 ** (strikes - 1)) * 60_000);
  cooldown = { detected_at: new Date().toISOString(), until: new Date(Date.now() + delay).toISOString(), strikes, reason: "Instagram application request limit" };
  await fs.mkdir(logsDir, { recursive: true });
  await fs.writeFile(cooldownPath, JSON.stringify(cooldown, null, 2) + "\n");
  throw Object.assign(new Error(`Instagram rate limited; all requests deferred until ${cooldown.until}`), { definitiveRejection: true });
}

function assertInstagramAvailable() {
  if (Date.parse(cooldown.until || "") > Date.now()) throw new Error(`Instagram cooling down until ${cooldown.until}`);
  if (quota.blocked) throw new Error(`Instagram publishing quota is blocked; capacity check ${quota.next_check_at}`);
  if (quota.valid === false) throw new Error(`Instagram publishing quota check unavailable; retry at ${quota.next_check_at || "the next scheduler cycle"}`);
}

const queueNames = (await fs.readdir(queueDir).catch(error => {
  if (error.code !== "ENOENT") queueReadErrors.push({ file: queueDir, id: "queue", platform: "publisher", status: "failed", reason: "queue_read_failed", error: error.message });
  return [];
})).filter((name) => name.endsWith(".json")).sort();
const queueRecords = (await Promise.all(queueNames.map(async (name) => {
  try {
    return { name, item: normalizeCarousel(JSON.parse(await fs.readFile(path.join(queueDir, name), "utf8"))) };
  } catch (error) {
    queueReadErrors.push({ file: name, id: name.replace(/\.json$/i, ""), platform: "publisher", status: "failed", reason: "invalid_queue_json", error: error.message });
    return null;
  }
}))).filter(Boolean);

// Never send the same editorial copy repeatedly.  Source accounts sometimes
// repost an identical statement under different shortcodes; publishing that
// text three times in a row makes the feed look stalled and spammy.  Compare
// only the body (without the Rap Wire footer) and retain the newest item.
const captionFingerprint = (value) => String(value || "")
  .replace(/\s*Rap\s*Wire 24\/7[\s\S]*$/i, "")
  .replace(/\s+/g, " ")
  .trim()
  .toLowerCase();
const publishedCaptionFingerprints = new Set(queueRecords
  .map(({item}) => item)
  .filter(item => item.status === "published" && (item.instagram_media_id || item.threads_media_id))
  .sort((a, b) => (Date.parse(b.published_at || b.threads_published_at || "") || 0)
    - (Date.parse(a.published_at || a.threads_published_at || "") || 0))
  .slice(0, 12)
  .map(item => captionFingerprint(item.body))
  .filter(Boolean));
const recentlyPublishedItems = queueRecords
  .map(({item}) => item)
  .filter(item => item.status === 'published' && (item.instagram_media_id || item.threads_media_id));

const files = queueRecords
  .sort((left, right) => {
    const readyDelta = Number(right.item.status === "ready") - Number(left.item.status === "ready");
    if (readyDelta) return readyDelta;
    const priorityDelta = Number(right.item.publish_priority || 0) - Number(left.item.publish_priority || 0);
    return priorityDelta || left.name.localeCompare(right.name);
  })
  .map((record) => record.name);

const maxFeedPostsPerRun = 1;
const pacingPath = path.join(logsDir, "publisher-pacing.json");
const recoveryAuthorization = await readStateJson(path.join(logsDir, 'instagram-recovery.json'), {}, "instagram-recovery");
const pacing = await readStateJson(pacingPath, {}, "publisher-pacing");

const runStartedAt = new Date().toISOString();
// Version this transition so historical high-frequency output never consumes
// the fresh editorial budget. The confirmed-feed timestamp still enforces the
// full 90-minute gap before the first new post.
if (pacing.editorial_pacing_version !== 'engagement-v1') {
  pacing.editorial_pacing_version = 'engagement-v1';
  pacing.editorial_pacing_started_at = runStartedAt;
}
if (process.env.RAPWIRE_SKIP_PACING_GUARD !== "1" && Date.now() - Date.parse(pacing.last_run_at || "") < THREADS_INTERVAL_MS) {
  console.log("One-minute scheduler interval has not elapsed; no platform requests made.");
  process.exit(0);
}
const instagramCycleDue = Date.now() - (Date.parse(pacing.last_instagram_cycle_at || pacing.last_run_at || "") || 0) >= 120_000;
if (instagramCycleDue) pacing.last_instagram_cycle_at = runStartedAt;
await fs.mkdir(logsDir, { recursive: true });
await fs.writeFile(pacingPath, JSON.stringify({ ...pacing, last_run_at: runStartedAt }) + "\n");
let feedPostsPublishedThisRun = 0;
let olderStoryAttemptsThisRun = 0;
let videoAttemptsThisRun = 0;

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const requestTimeoutMs = 90_000;
const signature = "@Rapwire247";
const mediaUrl = (relativePath) => `https://raw.githubusercontent.com/${repository}/${refName}/${relativePath}`;

// Source media is needed until every required feed delivery has been confirmed.
// Once Instagram and Threads both have durable media IDs, the raw GitHub asset
// is no longer needed and can be removed safely. Queue metadata and publication
// IDs remain so reconciliation, dedupe, and reporting continue to work. Cleanup
// is best-effort: a deletion failure must never turn a successful post into a
// failed run or block the next item.
async function cleanupPublishedMedia(item, itemPath) {
  if (item.media_cleanup_at || item.status !== 'published'
    || !item.instagram_media_id || !item.threads_media_id || !item.video) return false;
  const mediaPath = path.resolve(root, item.video);
  try {
    const trash = path.join(os.homedir(), ".Trash");
    await fs.mkdir(trash, { recursive: true });
    const archivedName = `RapWire-${Date.now()}-${path.basename(mediaPath)}`;
    await fs.rename(mediaPath, path.join(trash, archivedName));
    item.media_cleanup_at = new Date().toISOString();
    item.media_cleanup_status = 'moved_to_trash_after_confirmed_publication';
    await save(itemPath, item);
    console.log(`Moved published media to Trash: ${item.video}`);
    return true;
  } catch (error) {
    item.media_cleanup_status = 'pending';
    item.media_cleanup_error = error.message;
    await save(itemPath, item).catch(() => {});
    console.warn(`Media cleanup deferred for ${item.id}: ${error.message}`);
    return false;
  }
}

async function refreshQuota(force = false) {
  if (!force && !instagramCycleDue) return;
  if (!instagramAuthAvailable) {
    quota = { ...quota, valid: false, blocked: false, next_check_at: new Date(Date.now() + 5 * 60000).toISOString(), reason: instagramAuthError || "Instagram credential or user ID is missing" };
    await fs.writeFile(quotaPath, JSON.stringify(quota, null, 2) + "\n");
    return;
  }
  const recoveryItem = queueRecords.find(({item}) => item.id === recoveryAuthorization.item_id)?.item;
  const recoveryNeedsCheck = recoveryAuthorization.mode === 'one-feed-and-story'
    && Date.parse(recoveryAuthorization.expires_at || '') > Date.now()
    && recoveryItem && !recoveryItem.instagram_story_media_id && quota.blocked === false
    && Date.now() - Date.parse(quota.checked_at || '') >= 5 * 60000;
  if (Date.parse(cooldown.until || "") > Date.now() || (!force && Date.parse(quota.next_check_at || "") > Date.now() && !recoveryNeedsCheck)) return;
  try {
    const url = new URL(`${instagramBase}/${instagramUserId}/content_publishing_limit`);
    url.searchParams.set("fields", "quota_usage,config"); url.searchParams.set("access_token", instagramToken);
    const response = await fetch(url, { signal: AbortSignal.timeout(requestTimeoutMs) });
    const payload = await response.json();
    await checkInstagramRateLimit(response, payload);
    const data = payload.data?.[0];
    const usage = Number(data?.quota_usage), total = Number(data?.config?.quota_total);
    if (!response.ok || payload.error || !Number.isFinite(usage) || !Number.isFinite(total) || total <= 0) throw new Error(`Quota check unavailable: ${JSON.stringify(payload)}`);
    const rejectedAtUsage = quota.observed_rejection_at_usage ?? (/9\/2207042/.test(quota.reason || "") ? quota.usage : undefined);
    const effectiveTotal = rejectedAtUsage > 0 && Date.now() - Date.parse(quota.detected_at || "") < 86400000 ? Math.min(total, rejectedAtUsage) : total;
    quota = { ...quota, valid: true, checked_at: new Date().toISOString(), usage, total, effective_total: effectiveTotal, observed_rejection_at_usage: rejectedAtUsage, blocked: usage >= effectiveTotal, next_check_at: new Date(Date.now() + (usage >= effectiveTotal ? 3600000 : 15 * 60000)).toISOString(), reason: usage >= effectiveTotal ? "Publishing capacity exhausted; honoring actual publish rejection" : "Capacity available" };
  } catch (error) {
    const definitive = isDefinitiveInstagramQuotaBlock(quota.reason)
      || (quota.blocked === true && /publishing (?:capacity|quota)|2207042/i.test(error.message));
    if (definitive) {
      quota = { ...quota, valid: true, blocked: true, next_check_at: quota.next_check_at || new Date(Date.now() + 3600000).toISOString(), reason: quota.reason || error.message };
    } else {
      quota = { ...quota, valid: false, blocked: false, next_check_at: new Date(Date.now() + 5 * 60000).toISOString(), reason: `Temporary quota check failure: ${error.message}` };
    }
    console.error(error.message);
  }
  await fs.writeFile(quotaPath, JSON.stringify(quota, null, 2) + "\n");
}
await refreshQuota();

async function logAttempt(event) {
  if (noisyAttemptStatuses.has(event.status)) {
    const key = attemptKey(event);
    if (recentAttemptKeys.has(key)) return;
    recentAttemptKeys.add(key);
  }
  runEvents.push(event);
  await fs.mkdir(logsDir, { recursive: true });
  await fs.appendFile(attemptsLog, `${JSON.stringify({ timestamp: new Date().toISOString(), ...event })}\n`);
}

// Keep malformed queue/state files visible without allowing one bad record to
// abort the rest of the delivery pass.
for (const event of [...stateReadErrors, ...queueReadErrors]) await logAttempt(event);

const localThreadsUsage = new Set(queueRecords.map(({ item }) => item)
  .filter(item => item.threads_media_id && Date.parse(item.threads_published_at || "") > Date.now() - 86400000)
  .map(item => item.threads_media_id)).size;
const threadsAvailable = () => threadsAuthAvailable
  && threadsQuota.blocked === false
  && threadsQuota.valid !== false
  && !(Date.parse(threadsQuota.until || "") > Date.now())
  && Number.isFinite(threadsQuota.total) && Number.isFinite(threadsQuota.usage)
  && Math.max(localThreadsUsage, threadsQuota.usage) < threadsQuota.total;

async function checkThreadsRateLimit(response, payload) {
  if (payload.error?.code === 190 || /(?:error validating access token|session has expired|session has been invalidated)/i.test(String(payload.error?.message || ""))) {
    threadsAuthAvailable = false;
    threadsAuthError = `Threads authentication failed: ${payload.error?.message || "Meta rejected the access token"}`;
    throw Object.assign(new Error(threadsAuthError), { authFailure: true });
  }
  if (response.status !== 429 && ![4, 9, 17, 32, 613].includes(payload.error?.code)) return;
  const retry = response.headers.get("retry-after");
  const serverDelay = Number.isFinite(Number(retry)) ? Math.max(0, Number(retry) * 1000) : Math.max(0, Date.parse(retry) - Date.now()) || 0;
  const until = new Date(Date.now() + Math.max(serverDelay, 30 * 60000)).toISOString();
  threadsQuota = { ...threadsQuota, valid: true, blocked: true, until, next_check_at: until, reason: "Threads rate or publishing limit; retaining saved uploads" };
  await fs.writeFile(threadsQuotaPath, JSON.stringify(threadsQuota, null, 2) + "\n");
  throw Object.assign(new Error(`Threads limited until ${until}`), { definitiveRejection: true });
}

async function refreshThreadsQuota() {
  if (Date.parse(threadsQuota.next_check_at || "") > Date.now() || Date.parse(threadsQuota.until || "") > Date.now()) return;
  if (!threadsAuthAvailable) {
    threadsQuota = { ...threadsQuota, valid: false, blocked: true, next_check_at: new Date(Date.now() + 5 * 60000).toISOString(), reason: threadsAuthError || "Threads credential or user ID is missing" };
    await fs.writeFile(threadsQuotaPath, JSON.stringify(threadsQuota, null, 2) + "\n");
    return;
  }
  try {
    const url = new URL(`${threadsBase}/${threadsUserId}/threads_publishing_limit`);
    url.searchParams.set("fields", "quota_usage,config");
    url.searchParams.set("access_token", threadsToken);
    const response = await fetch(url, { signal: AbortSignal.timeout(requestTimeoutMs) });
    const payload = await response.json();
    await checkThreadsRateLimit(response, payload);
    const data = payload.data?.[0];
    const usage = Number(data?.quota_usage);
    const total = Number(data?.config?.quota_total);
    if (!response.ok || payload.error || !Number.isFinite(usage) || !Number.isFinite(total) || total <= 0) throw new Error(`Threads quota unavailable: ${JSON.stringify(payload)}`);
    const blocked = Math.max(localThreadsUsage, usage) >= total;
    threadsQuota = {
      ...threadsQuota,
      valid: true, checked_at: new Date().toISOString(), usage, total, blocked,
      next_check_at: new Date(Date.now() + (blocked ? 60 : 15) * 60000).toISOString(),
      reason: blocked ? "Threads publishing quota exhausted" : "Capacity available"
    };
  } catch (error) {
    const definitive = isDefinitiveThreadsQuotaBlock(threadsQuota.reason)
      || (threadsQuota.blocked === true && /publishing (?:capacity|quota)|rate|limit/i.test(error.message));
    if (definitive) {
      threadsQuota = { ...threadsQuota, valid: true, blocked: true, next_check_at: threadsQuota.next_check_at || threadsQuota.until || new Date(Date.now() + 60 * 60000).toISOString(), reason: threadsQuota.reason || error.message };
    } else {
      // Keep the hold visible to the watchdog, but mark it non-definitive so
      // the next bounded check can clear it. This pauses Threads only; the
      // Instagram lane remains independent.
      threadsQuota = { ...threadsQuota, valid: false, blocked: true, next_check_at: new Date(Date.now() + 5 * 60000).toISOString(), reason: `Temporary quota check failure: ${error.message}` };
    }
    console.error(error.message);
    await logAttempt({ platform: "threads", status: "failed", error: error.message });
  }
  await fs.writeFile(threadsQuotaPath, JSON.stringify(threadsQuota, null, 2) + "\n");
}
await refreshThreadsQuota();

function signedCaption(value, item = {}) {
  const source = String(item.source_handle || "").replace(/^@/, "");
  const sourcePattern = /^[A-Za-z0-9_.]+$/.test(source)
    ? new RegExp(`^@${source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i")
    : /$^/;
  const body = String(value || "")
    .trim()
    .replace(/(?:\n\n)?Rap\s*Wire 24\/7\.?\s*\n@Rapwire247(?:\s*\n@[A-Za-z0-9_.]+)?\s*$/i, "")
    .replace(/(?:\n\n)?RapWire 24\/7\.?\s*$/i, "")
    .replace(/(?:\n\n)?@Rapwire247\s*$/i, "")
    .split("\n")
    .filter(line => !sourcePattern.test(line.trim()) && line.trim().toLowerCase() !== "@rapwire247")
    .join("\n")
    .trim();
  return `${body}\n\n${signature}`;
}

function instagramCaption(value, item = {}) {
  return fitInstagramCaption(signedCaption(value, item));
}

// Threads rejects a post over 500 characters.  Keep the RapWire signature
// intact and shorten at a word boundary before the request is created, so one
// oversized carousel caption cannot strand an otherwise valid queue item.
function threadsCaption(value, item = {}) {
  const caption = signedCaption(value, item);
  if ([...caption].length <= 500) return caption;
  const suffix = `\n\n${signature}`;
  const room = 500 - [...suffix].length - 1;
  const body = caption.replace(new RegExp(`${suffix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), "").trim();
  const shortened = [...body].slice(0, Math.max(0, room)).join("").replace(/\s+\S*$/, "").trimEnd();
  return `${shortened}…${suffix}`;
}

function slideUrl(item, index) {
  const remote = Array.isArray(item.media_urls) ? item.media_urls[index] : "";
  return remote && /^https?:\/\//i.test(remote) ? remote : mediaUrl(carouselSlides(item)[index]);
}

function storyUrl(item) {
  const remote = item.story_media_url || "";
  return remote && /^https?:\/\//i.test(remote) ? remote : mediaUrl(item.story);
}

function videoUrl(item) {
  const remote = item.video_url || "";
  return remote && /^https?:\/\//i.test(remote) ? remote : mediaUrl(item.video);
}

function hasPublishableVisual(item) {
  if (item.visual_asset_type === "original_editorial_art" && item.ai_generated_art === true
    && Array.isArray(item.visual_asset_source_urls) && item.visual_asset_source_urls.length > 0) return true;
  if (item.visual_asset_type === "original_graphic" && item.visual_asset_rights === "owned") return true;
  if (item.visual_asset_type === "source_photo" && item.visual_asset_rights === "source_post_repost") {
    return Boolean(item.story || carouselSlides(item).length);
  }
  if (item.photo_recency_checked !== true) return false;
  if (!["event_specific", "same_campaign", "current_subject_portrait"].includes(item.photo_event_relevance)) return false;
  if (!item.photo_context_summary || typeof item.photo_context_summary !== "string") return false;
  const capturedAt = Date.parse(`${item.photo_capture_date}T00:00:00Z`);
  return Number.isFinite(capturedAt) && capturedAt <= Date.now();
}

async function save(itemPath, item) {
  const temporary = `${itemPath}.${process.pid}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(item, null, 2)}\n`);
  await fs.rename(temporary, itemPath);
}

async function instagramPost(endpoint, fields, recoveryItem = null, recoveryLane = null) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // Meta quota is read immediately before every Instagram write. The saved
    // state still protects us if the API is temporarily unavailable.
    await refreshQuota(true);
    assertInstagramAvailable();
    const liveRecovery = recoveryItem ? recoveryPolicy([recoveryItem], {
      quota, authorization: recoveryAuthorization, lastFeedPublishedAt: pacing.last_feed_published_at
    }) : {};
    const recoveryAllowed = recoveryItem?.id === liveRecovery.item_id
      && ((recoveryLane === 'feed' && liveRecovery.feed_allowed) || (recoveryLane === 'story' && liveRecovery.story_allowed));
    // Keep the editorial rolling-day budget independent from Meta's account
    // quota counter. `quota.usage` can include posts not present in our
    // durable queue, whereas this guard must agree with publicationPolicy()
    // and its exact next eligible timestamp.
    if (endpoint === "media_publish" && !recoveryAllowed && instagramPublicationsInRollingDay >= deliveryPolicy.instagram_daily_cap) {
      throw Object.assign(new Error("Rolling-day safety cap reached (feed plus Stories); queued for later"), { definitiveRejection: true });
    }
    const body = new URLSearchParams({ ...fields, access_token: instagramToken });
    const response = await fetch(`${instagramBase}/${instagramUserId}/${endpoint}`, {
      method: "POST",
      body,
      signal: AbortSignal.timeout(requestTimeoutMs)
    });
    const payload = await response.json();
    await checkInstagramRateLimit(response, payload);
    if (response.ok && !payload.error) {
      if (endpoint === "media_publish") {
        instagramPublicationsInRollingDay += 1;
        if (Number.isFinite(quota.usage)) {
          quota.usage += 1; quota.blocked = quota.usage >= (quota.effective_total || quota.total);
          await fs.writeFile(quotaPath, JSON.stringify(quota, null, 2) + "\n");
        }
      }
      return payload;
    }
    const mediaNotReady = endpoint === "media_publish"
      && payload.error?.code === 9007
      && payload.error?.error_subcode === 2207027;
    const retryable = mediaNotReady && attempt < 2;
    if (!retryable) throw Object.assign(new Error(`${endpoint} failed: ${JSON.stringify(payload)}`), { definitiveRejection: Boolean(payload.error) && payload.error.code !== 1 && response.status < 500 });
    await sleep((attempt + 1) * 15_000);
  }
}

async function waitForInstagramContainer(containerId) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assertInstagramAvailable();
    const url = new URL(`${instagramBase}/${containerId}`);
    url.searchParams.set("fields", "status_code,status");
    url.searchParams.set("access_token", instagramToken);
    const response = await fetch(url, { signal: AbortSignal.timeout(requestTimeoutMs) });
    const payload = await response.json();
    await checkInstagramRateLimit(response, payload);
    if (!response.ok || payload.error) throw new Error(`Instagram status check failed: ${JSON.stringify(payload)}`);
    if (payload.status_code === "FINISHED") return;
    if (["ERROR", "EXPIRED"].includes(payload.status_code)) {
      throw new Error(`Instagram container ${containerId} failed: ${JSON.stringify(payload)}`);
    }
    await sleep(60_000);
  }
  throw new Error(`Instagram container ${containerId} did not finish in time`);
}

async function threadsPost(endpoint, fields) {
  if (!threadsAvailable()) throw Object.assign(new Error("Threads publishing capacity unavailable; queued for later"), { definitiveRejection: true });
  if (!threadsToken || !threadsUserId) throw new Error("Missing THREADS_ACCESS_TOKEN or THREADS_USER_ID");
  const body = new URLSearchParams({ ...fields, access_token: threadsToken });
  const response = await fetch(`${threadsBase}/${threadsUserId}/${endpoint}`, {
    method: "POST",
    body,
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  const payload = await response.json();
  await checkThreadsRateLimit(response, payload);
  if (!response.ok || payload.error) throw Object.assign(new Error(`Threads ${endpoint} failed: ${JSON.stringify(payload)}`), { definitiveRejection: Boolean(payload.error) && response.status < 500 });
  if (endpoint === "threads_publish") {
    threadsQuota.usage = Math.max(localThreadsUsage, threadsQuota.usage) + 1;
    threadsQuota.blocked = threadsQuota.usage >= threadsQuota.total;
    await fs.writeFile(threadsQuotaPath, JSON.stringify(threadsQuota, null, 2) + "\n");
  }
  return payload;
}

async function facebookPost(item, itemPath) {
  if (!facebookToken || !facebookPageId || item.facebook_media_id || item.content_type !== "video") return false;
  
  const lastFB = Date.parse(pacing.last_facebook_published_at || '') || 0;
  if (Date.now() - lastFB < FACEBOOK_INTERVAL_MS) return false;
  // Keep an expired/invalid Page credential from being hammered every five
  // minutes. This hold is Facebook-only; Instagram and Threads continue.
  if (Date.parse(pacing.facebook_retry_at || '') > Date.now()) return false;

  try {
    if (item.content_type !== "video" || !item.video) return;
    const sourceUrl = videoUrl(item);
    const caption = signedCaption(item.caption, item);
    
    const formData = new FormData();
    formData.append("source", sourceUrl);
    formData.append("description", caption);
    formData.append("access_token", facebookToken);

    const response = await fetch(`${facebookBase}/${facebookPageId}/videos`, {
      method: "POST",
      body: formData,
      signal: AbortSignal.timeout(requestTimeoutMs)
    });
    const payload = await response.json();
    
    if (!response.ok || payload.error) throw new Error(`Facebook failed: ${JSON.stringify(payload)}`);
    
    item.facebook_media_id = payload.id;
    item.facebook_published_at = new Date().toISOString();
    pacing.last_facebook_published_at = item.facebook_published_at;
    delete pacing.facebook_retry_at;
    
    await save(itemPath, item);
    await fs.writeFile(pacingPath, JSON.stringify({ ...pacing, last_facebook_published_at: item.facebook_published_at }) + "\n");
    await logAttempt({ file: itemPath, id: item.id, platform: "facebook", status: "published", media_id: payload.id });
    console.log(`Published Facebook ${item.id}: ${payload.id}`);
    return true;
  } catch (error) {
    item.facebook_error = error.message;
    if (/access token|oauth|190|session has expired|invalid.*token/i.test(error.message)) {
      pacing.facebook_retry_at = new Date(Date.now() + 30 * 60_000).toISOString();
      await fs.writeFile(pacingPath, JSON.stringify({ ...pacing }) + "\n");
    }
    await save(itemPath, item);
    await logAttempt({ file: itemPath, id: item.id, platform: "facebook", status: "failed", error: error.message });
    console.error(`Facebook failed for ${item.id}: ${error.message}`);
    return false;
  }
}

async function inspectContainer(platform, id) {
  if (platform === "instagram") assertInstagramAvailable();
  const url = new URL(`${platform === "instagram" ? instagramBase : threadsBase}/${id}`);
  url.searchParams.set("fields", platform === "instagram" ? "status_code,status" : "status,error_message");
  url.searchParams.set("access_token", platform === "instagram" ? instagramToken : threadsToken);
  const response = await fetch(url, { signal: AbortSignal.timeout(requestTimeoutMs) });
  const payload = await response.json();
  if (platform === "instagram") await checkInstagramRateLimit(response, payload);
  else await checkThreadsRateLimit(response, payload);
  if (!response.ok || payload.error) throw new Error(`${platform} status check failed: ${JSON.stringify(payload)}`);
  return payload;
}

async function verifyPublication(item, itemPath, prefix) {
  if (item[`${prefix}_verified_at`] || !item[`${prefix}_media_id`]) return;
  const isThreads = prefix === "threads";
  if (!isThreads && !instagramAvailable()) return;
  const url = new URL(`${isThreads ? threadsBase : instagramBase}/${item[`${prefix}_media_id`]}`);
  url.searchParams.set("fields", prefix === "instagram_story" ? "id,media_type" : "id,permalink");
  url.searchParams.set("access_token", isThreads ? threadsToken : instagramToken);
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(requestTimeoutMs) });
    const payload = await response.json();
    if (!isThreads) await checkInstagramRateLimit(response, payload);
    if (!response.ok || payload.error || String(payload.id) !== String(item[`${prefix}_media_id`])) throw new Error(JSON.stringify(payload));
    item[`${prefix}_verified_at`] = new Date().toISOString();
    if (payload.permalink) item[`${prefix}_permalink`] = payload.permalink;
    delete item[`${prefix}_verification_error`];
  } catch (error) {
    item[`${prefix}_verification_error`] = error.message;
    await logAttempt({ id: item.id, platform: prefix, status: "verification_failed", error: error.message });
  }
  await save(itemPath, item);
}

async function prepareInstagramReel(item, itemPath) {
  if (!item.instagram_container_id) {
    const reel = await instagramPost("media", {
      media_type: "REELS",
      video_url: videoUrl(item),
      caption: instagramCaption(item.caption, item),
      share_to_feed: "true"
    });
    item.instagram_container_id = reel.id;
    item.instagram_container_created_at = new Date().toISOString();
    item.instagram_container_checked_at = new Date().toISOString();
    await save(itemPath, item);
  }
}

async function publishInstagramReel(item, itemPath) {
  assertInstagramAvailable();
  return advanceContainer({ item, prefix: "instagram",
    create: () => instagramPost("media", { media_type: "REELS", video_url: videoUrl(item), caption: instagramCaption(item.caption, item), share_to_feed: "true" }),
    inspect: id => inspectContainer("instagram", id),
    publish: id => instagramPost("media_publish", { creation_id: id }, item, "feed"),
    save: () => save(itemPath, item)
  });
}

async function publishInstagramFeed(item) {
  const slides = carouselSlides(item);
  if (slides.length === 1) {
    const image = await instagramPost("media", {
      image_url: slideUrl(item, 0),
      caption: instagramCaption(item.caption, item)
    });
    await waitForInstagramContainer(image.id);
    return instagramPost("media_publish", { creation_id: image.id });
  }
  const childIds = [];
  for (let index = 0; index < slides.length; index += 1) {
    const child = await instagramPost("media", { image_url: slideUrl(item, index), is_carousel_item: "true" });
    await waitForInstagramContainer(child.id);
    childIds.push(child.id);
  }
  const carousel = await instagramPost("media", {
    media_type: "CAROUSEL",
    children: childIds.join(","),
    caption: instagramCaption(item.caption, item)
  });
  await waitForInstagramContainer(carousel.id);
  return instagramPost("media_publish", { creation_id: carousel.id });
}

async function publishInstagramStory(item, itemPath) {
  const isVideoItem = item.content_type === "video";
  if (!hasPublishableStoryAsset(item)) throw new Error("Story asset missing or unsupported");
  const oldId = String(item.instagram_story_error || "").match(/Instagram container (\d+) did not finish/);
  if (!item.instagram_story_container_id && oldId) {
    item.instagram_story_container_id = oldId[1];
    await save(itemPath, item);
  }
  return advanceContainer({ item, prefix: "instagram_story",
    create: () => instagramPost("media", isVideoItem
      ? { media_type: "STORIES", video_url: item.story_video ? mediaUrl(item.story_video) : videoUrl(item) }
      : { media_type: "STORIES", image_url: storyUrl(item) }),
    inspect: id => inspectContainer("instagram", id),
    publish: id => instagramPost("media_publish", { creation_id: id }, item, "story"),
    save: () => save(itemPath, item)
  });
}

async function publishThreadsCarousel(item) {
  const slides = carouselSlides(item);
  if (slides.length === 1) {
    const image = await threadsPost("threads", {
      media_type: "IMAGE",
      image_url: slideUrl(item, 0),
      text: threadsCaption(item.threads_text || item.caption, item)
    });
    await waitForThreadsContainer(image.id);
    return threadsPost("threads_publish", { creation_id: image.id });
  }
  const children = [];
  for (let index = 0; index < slides.length; index += 1) {
    const child = await threadsPost("threads", {
      media_type: "IMAGE",
      image_url: slideUrl(item, index),
      is_carousel_item: "true"
    });
    await waitForThreadsContainer(child.id);
    children.push(child.id);
  }
  const carousel = await threadsPost("threads", {
    media_type: "CAROUSEL",
    children: children.join(","),
    text: threadsCaption(item.threads_text || item.caption, item)
  });
  await waitForThreadsContainer(carousel.id);
  return threadsPost("threads_publish", { creation_id: carousel.id });
}

async function waitForThreadsContainer(containerId) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const url = new URL(`${threadsBase}/${containerId}`);
    url.searchParams.set("fields", "status,error_message");
    url.searchParams.set("access_token", threadsToken);
    const response = await fetch(url, { signal: AbortSignal.timeout(requestTimeoutMs) });
    const payload = await response.json();
    await checkThreadsRateLimit(response, payload);
    if (!response.ok || payload.error) throw new Error(`Threads status check failed: ${JSON.stringify(payload)}`);
    if (payload.status === "FINISHED") return;
    if (["ERROR", "EXPIRED"].includes(payload.status)) {
      throw new Error(`Threads container ${containerId} failed: ${JSON.stringify(payload)}`);
    }
    await sleep(60_000);
  }
  throw new Error(`Threads container ${containerId} did not finish in time`);
}

async function publishThreadsVideo(item, itemPath) {
  return advanceContainer({ item, prefix: "threads", checkIntervalMs: THREADS_INTERVAL_MS,
    create: () => threadsPost("threads", { media_type: "VIDEO", video_url: videoUrl(item), text: threadsCaption(item.threads_text || item.caption, item) }),
    inspect: id => inspectContainer("threads", id),
    publish: id => threadsPost("threads_publish", { creation_id: id }),
    save: () => save(itemPath, item)
  });
}

function contentPromiseIsKept(item) {
  const headline = String(item.headline || "");
  const body = String(item.body || "");
  const words = body.trim().split(/\s+/).filter(Boolean);
  if (item.content_type === "video") {
    return captionIsBound(item) && words.length >= 4 && /[.!?]/.test(body);
  }
  const numberedDetails = body.match(/\b\d+\.\s/g) || [];
  if (/(?:\[\s*(?:…|\.{3})\s*\]|(?:…|\.{3}))\s*$/.test(body) || /\[\s*(?:…|\.{3})\s*\]/.test(body)) {
    return false;
  }
  const numericPromise = headline.match(/\b(?:all|top)\s+(\d+)\b|\b(\d+)\s+best\b/i);
  if (/\b(?:ranked|ranking|top\s+\d+|best\s+\d+|\d+\s+best)\b/i.test(headline)) {
    const required = numericPromise ? Number(numericPromise[1] || numericPromise[2]) : 5;
    return numberedDetails.length >= required;
  }
  const completeSentences = body.match(/[^.!?]+[.!?]+/g) || [];
  return words.length >= 45 && completeSentences.length >= 2;
}

const rollingDayStart = Date.now() - 24 * 60 * 60 * 1000;
let instagramPublicationsInRollingDay = 0;
for (const file of files) {
  const item = queueRecords.find(record => record.name === file)?.item;
  if (!item) continue;
  if (item.instagram_media_id && Date.parse(item.published_at || item.instagram_published_at || "") >= rollingDayStart) instagramPublicationsInRollingDay += 1;
  if (item.instagram_story_media_id && Date.parse(item.instagram_story_published_at || "") >= rollingDayStart) instagramPublicationsInRollingDay += 1;
}
const deliveryPolicy = publicationPolicy(queueRecords.map(record => record.item), {
  quota, lastFeedPublishedAt: pacing.last_feed_published_at,
  policyStartedAt: pacing.editorial_pacing_started_at, includeStories: publishInstagramStories
});
const recovery = recoveryPolicy(queueRecords.map(record => record.item), {
  quota, authorization: recoveryAuthorization, lastFeedPublishedAt: pacing.last_feed_published_at
});

const processingCount = queueRecords.filter(({ item }) => item.status === "ready"
  && item.content_type === "video" && item.instagram_container_id && !item.instagram_reconcile_required
  && !(Date.parse(item.instagram_retry_at || "") > Date.now())
  && contentPromiseIsKept(item)).length;
const readyEditorialCarousel = queueRecords.some(({ item }) => item.status === "ready"
  && item.content_type !== "video" && carouselSlides(item).length >= 2
  && item.layout_template === "rapwire-unified-v3" && hasPublishableVisual(item)
  && item.text_overflow_checked === true && item.rendered_body_text === item.body
  && item.content_claim_checked === true && item.editorial_substance_checked === true
  && item.source_policy_checked === true && item.rap_relevance_checked === true
  // A carousel that will fail its final copy contract must not block every
  // valid video from the feed lane. The full loop applies this same gate.
  && contentPromiseIsKept(item)
  && carouselEditorialIssues(item).length === 0
  && !(Date.parse(item.instagram_retry_at || "") > Date.now())
  && (!item.publish_after || Date.parse(item.publish_after) <= Date.now()));
const pendingStory = queueRecords.some(({ item }) => item.status === "published"
  && hasPublishableStoryAsset(item) && isCurrentStoryCandidate(item) && !item.instagram_story_media_id
  && !item.instagram_story_reconcile_required && !(Date.parse(item.instagram_story_retry_at || "") > Date.now())
  && (!/^(124|125|126|127|128|129)-/.test(item.id || "") || item.logo_position === "bottom-left"));
// Stories are intentionally disabled in this workflow. Do not let outstanding
// Story work reserve the only feed lane, or Instagram can remain idle forever.
const preferStory = publishInstagramStories && !recovery.feed_allowed && pendingStory && pacing.last_instagram_lane === "feed";
const uploadSlots = instagramAvailable() && !preferStory && (deliveryPolicy.feed_allowed || recovery.feed_allowed)
  ? Math.max(0, 1 - processingCount) : 0;
const uploadCandidates = files.map(name => queueRecords.find(record => record.name === name))
  .filter(({ item }) => !readyEditorialCarousel && item.status === "ready" && item.content_type === "video"
    && !publishedCaptionFingerprints.has(captionFingerprint(item.body))
    && (deliveryPolicy.feed_allowed || (recovery.feed_allowed && item.id === recovery.item_id))
    && !item.instagram_container_id && String(item.video || "").endsWith(".mp4")
    && !item.instagram_reconcile_required && !(Date.parse(item.instagram_retry_at || "") > Date.now())
    && (!item.publish_after || Date.parse(item.publish_after) <= Date.now())
    && item.layout_template === "rapwire-video-grid-safe-v1"
    && item.text_overflow_checked === true && item.rendered_body_text === item.body
    && item.content_claim_checked === true && item.editorial_substance_checked === true
    && contentPromiseIsKept(item) && item.source_policy_checked === true && item.rap_relevance_checked === true
    && (!/^(124|125|126|127|128|129)-/.test(item.id || "") || item.logo_position === "bottom-left")
    && !isRecentStoryDuplicate(item, recentlyPublishedItems))
  .slice(0, uploadSlots);
console.log(`Instagram selection: slots=${uploadSlots} processing=${processingCount} cycle_due=${instagramCycleDue} feed_allowed=${deliveryPolicy.feed_allowed} available=${instagramAvailable()} ready_videos=${queueRecords.filter(({ item }) => item.status === "ready" && item.content_type === "video").length} editorial_carousel_ready=${readyEditorialCarousel} candidates=${uploadCandidates.length}`);

await Promise.all(uploadCandidates.map(async ({ name, item }) => {
  try {
    instagramSteps += 1;
    instagramLane = "feed";
    await prepareInstagramReel(item, path.join(queueDir, name));
    console.log(`Prepared upload ${item.id}: ${item.instagram_container_id}`);
  } catch (error) {
    await logAttempt({ file: name, id: item.id, platform: "instagram", status: "failed", error: error.message });
    console.error(`Instagram prepare failed for ${name}: ${error.message}`);
  }
}));

let lastThreadsTime = Math.max(Date.parse(pacing.last_threads_published_at || '') || 0,
  ...queueRecords.map(({item}) => item.threads_media_id ? Date.parse(item.threads_published_at || '') || 0 : 0));
const threadsInFlightId = queueRecords.find(({item}) => ['ready','published'].includes(item.status)
  && item.threads_container_id && !item.threads_media_id && !item.threads_reconcile_required
  && item.rap_relevance_checked === true && contentPromiseIsKept(item)
  && (!item.publish_after || Date.parse(item.publish_after) <= Date.now())
  && (item.status !== 'ready' || (item.source_policy_checked === true
    && item.text_overflow_checked === true && item.rendered_body_text === item.body
    && item.content_claim_checked === true && item.editorial_substance_checked === true
    && (item.content_type === 'video' ? item.layout_template === 'rapwire-video-grid-safe-v1'
      : item.layout_template === 'rapwire-unified-v3' && hasPublishableVisual(item))))
  && !(Date.parse(item.threads_retry_at || '') > Date.now()))?.item.id;

async function deliverThreads(item, itemPath, file) {
  const isVideoItem = item.content_type === 'video';
  const resumingThreadsContainer = threadsInFlightId === item.id;
  if (!threadsAvailable() || threadsSteps >= 1 || item.threads_media_id || item.threads_reconcile_required
    || (!resumingThreadsContainer && Date.now() - lastThreadsTime < THREADS_PUBLISH_INTERVAL_MS)
    || (threadsInFlightId && item.id !== threadsInFlightId)
    || item.rap_relevance_checked !== true || (isVideoItem && !captionIsBound(item))
    || Date.parse(item.threads_retry_at || '') > Date.now()
    || ![undefined,'pending','failed','skipped_for_instagram_only_post'].includes(item.threads_status)) return;
  try {
    threadsSteps += 1;
    const published = isVideoItem ? await publishThreadsVideo(item, itemPath) : await publishThreadsCarousel(item);
    if (!published) {
      item.threads_status = 'pending';
    } else {
      item.threads_status = 'published';
      item.threads_media_id = published.id;
      item.threads_published_at = new Date().toISOString();
      delete item.threads_error;
      lastThreadsTime = Date.parse(item.threads_published_at);
      pacing.last_threads_published_at = item.threads_published_at;
      await save(itemPath, item);
      await fs.writeFile(pacingPath, JSON.stringify({ ...pacing, last_run_at: runStartedAt }) + '\n');
      await logAttempt({ file, id: item.id, platform: 'threads', status: 'published', media_id: published.id });
      console.log(`Published Threads ${file}: ${published.id}`);
      await verifyPublication(item, itemPath, 'threads');
    }
  } catch (error) {
    item.threads_status = 'failed';
    item.threads_error = error.message;
    item.threads_retry_at = new Date(Date.now() + 30 * 60000).toISOString();
    await logAttempt({ file, id: item.id, platform: 'threads', status: 'failed', error: error.message });
    console.error(`Threads failed for ${file}: ${error.message}`);
  }
  await save(itemPath, item);
}

for (const file of files) {
  const itemPath = path.join(queueDir, file);
  const record = queueRecords.find(candidate => candidate.name === file);
  if (!record) continue;
  const item = normalizeCarousel(record.item);
  const wasReady = item.status === "ready";
  const legacyRightLogo = /^(124|125|126|127|128|129)-/.test(item.id || "") && item.logo_position !== "bottom-left";
  if (item.content_type === "video" && legacyRightLogo) {
    await logAttempt({ file, id: item.id, platform: "instagram", status: "deferred", reason: "bottom_left_logo_rebuild_required" });
    continue;
  }
  const isVideoItem = item.content_type === "video";
  const carouselIssues = isVideoItem ? [] : carouselEditorialIssues(item);
  if (item.status === "ready" && carouselIssues.length) {
    item.status = "paused";
    item.pause_reason = `Carousel contract blocked: ${carouselIssues.join("; ")}`;
    await save(itemPath, item);
    await logAttempt({ file, id: item.id, platform: "publisher", status: "skipped", reason: "carousel_editorial_contract", error: carouselIssues.join("; ") });
    console.error(`Skipped ${file}: ${item.pause_reason}`);
    continue;
  }
  if (!isVideoItem && (carouselSlides(item).length < 1 || carouselSlides(item).length > 10)) {
    console.error(`Skipped ${file}: image posts require 1-10 complete, readable images`);
    await logAttempt({ file, id: item.id, platform: "instagram", status: "skipped", reason: "invalid_image_slide_count" });
    continue;
  }
  if (isVideoItem && (!item.video || !String(item.video).endsWith(".mp4"))) {
    console.error(`Skipped ${file}: RapWire video item is missing its MP4 asset`);
    await logAttempt({ file, id: item.id, platform: "instagram", status: "skipped", reason: "missing_video_asset" });
    continue;
  }
  if (item.status === "paused" || item.status === "media_refresh_required") continue;
  if (item.publish_after && Date.parse(item.publish_after) > Date.now()) continue;

  if (item.status === "ready") {
    // A queue writer once stored a caption FILE PATH instead of the caption
    // text; a path must never reach the Meta API as caption copy. Resolve it
    // to the file's contents, or skip the item if the file is unreadable.
    if (captionLooksLikeFilePath(item.caption)) {
      try {
        const { contents } = await resolveCaptionFileContents(item.caption, root);
        item.caption = contents;
        await save(itemPath, item);
      } catch (error) {
        console.error(`Skipped ${file}: caption file unreadable (${error.message})`);
        await logAttempt({ file, id: item.id, platform: "instagram", status: "skipped", reason: "caption_file_unreadable" });
        continue;
      }
    }
    // Deduplication applies before creating a *new* post. Once Threads has a
    // saved container, it must be resumed even if another account/source used
    // the same caption; otherwise that in-flight post can block the whole
    // Threads lane indefinitely.
    if (publishedCaptionFingerprints.has(captionFingerprint(item.body)) && threadsInFlightId !== item.id) {
      await logAttempt({ file, id: item.id, platform: "instagram", status: "skipped", reason: "duplicate_recent_caption" });
      continue;
    }
    const normalizedCaption = signedCaption(item.caption, item);
    const normalizedThreadsText = threadsCaption(item.threads_text || item.caption, item);
    if (item.caption !== normalizedCaption || item.threads_text !== normalizedThreadsText) {
      item.caption = normalizedCaption;
      item.threads_text = normalizedThreadsText;
      await save(itemPath, item);
    }
    if ((!isVideoItem && item.layout_template !== "rapwire-unified-v3")
      || (isVideoItem && item.layout_template !== "rapwire-video-grid-safe-v1")) {
      console.error(`Skipped ${file}: asset does not use the locked RapWire template`);
      await logAttempt({ file, id: item.id, platform: "instagram", status: "skipped", reason: "invalid_layout_template" });
      continue;
    }
    if (item.text_overflow_checked !== true || item.rendered_body_text !== item.body) {
      console.error(`Skipped ${file}: copy completeness/overflow verification failed`);
      await logAttempt({ file, id: item.id, platform: "instagram", status: "skipped", reason: "copy_or_overflow_check_failed" });
      continue;
    }
    if (item.content_claim_checked !== true || item.editorial_substance_checked !== true || !contentPromiseIsKept(item)) {
      console.error(`Skipped ${file}: headline promise or editorial substance check failed`);
      await logAttempt({ file, id: item.id, platform: "instagram", status: "skipped", reason: "editorial_substance_check_failed" });
      continue;
    }
    if (item.source_policy_checked !== true || item.rap_relevance_checked !== true) {
      console.error(`Skipped ${file}: approved-source or rap-only verification is missing`);
      await logAttempt({ file, id: item.id, platform: "instagram", status: "skipped", reason: "source_or_rap_relevance_check_failed" });
      continue;
    }
    if (!isVideoItem && !hasPublishableVisual(item)) {
      console.error(`Skipped ${file}: current/relevant visual verification is missing`);
      await logAttempt({ file, id: item.id, platform: "instagram", status: "skipped", reason: "visual_verification_missing" });
      continue;
    }
    if (isVideoItem && facebookSteps < 1 && await facebookPost(item, itemPath)) facebookSteps += 1;
    await deliverThreads(item, itemPath, file);
    if (feedPostsPublishedThisRun >= maxFeedPostsPerRun) {
      await logAttempt({ file, id: item.id, platform: "instagram", status: "deferred", reason: "run_feed_limit_reached" });
      continue;
    }
    if (!deliveryPolicy.feed_allowed && !(recovery.feed_allowed && item.id === recovery.item_id)) {
      await logAttempt({ file, id: item.id, platform: "instagram", status: "deferred", reason: "feed_cadence_or_reserved_daily_budget", next_feed_eligible_at: deliveryPolicy.next_feed_eligible_at });
      continue;
    }
    let published;
    if (!instagramAvailable() || instagramSteps >= 1 || preferStory || item.instagram_reconcile_required || Date.parse(item.instagram_retry_at || "") > Date.now()) continue;
    if (isVideoItem) {
      // advanceContainer creates the first Reel container when none exists, then
      // resumes that saved container on a later cycle. Requiring an existing ID
      // here made every new video skip Instagram forever while Threads continued.
      if (videoAttemptsThisRun >= 1) continue;
      videoAttemptsThisRun += 1;
    }
    try {
      instagramSteps += 1;
      instagramLane = "feed";
      published = isVideoItem ? await publishInstagramReel(item, itemPath) : await publishInstagramFeed(item);
    } catch (error) {
      item.instagram_error = error.message;
      if (!(Date.parse(item.instagram_retry_at || "") > Date.now())) item.instagram_retry_at = new Date(Date.now() + 10 * 60_000).toISOString();
      await save(itemPath, item);
      await logAttempt({ file, id: item.id, platform: "instagram", status: "failed", error: error.message });
      console.error(`Instagram failed for ${file}: ${error.message}`);
      continue;
    }
    if (!published) continue;
    item.status = "published";
    item.instagram_media_id = published.id;
    delete item.instagram_error;
    item.published_at = new Date().toISOString();
    await logAttempt({ file, id: item.id, platform: "instagram", status: "published", media_id: published.id, content_type: item.content_type || "carousel" });
    await save(itemPath, item);
    pacing.last_feed_published_at = item.published_at;
    await fs.writeFile(pacingPath, JSON.stringify({ ...pacing, last_run_at: runStartedAt }) + "\n");
    await verifyPublication(item, itemPath, "instagram");
    feedPostsPublishedThisRun += 1;
    console.log(`Published Instagram feed ${file}: ${published.id}`);
  }

  if (item.status !== "published") continue;

  if (isVideoItem && facebookSteps < 1 && await facebookPost(item, itemPath)) facebookSteps += 1;

  const storyPending = !item.instagram_story_media_id && item.instagram_story_status !== "published";
  if (publishInstagramStories && instagramAvailable() && (deliveryPolicy.story_allowed || (recovery.story_allowed && item.id === recovery.item_id)) && instagramSteps < 1 && hasPublishableStoryAsset(item) && isCurrentStoryCandidate(item) && storyPending
    && !item.instagram_story_reconcile_required && !(Date.parse(item.instagram_story_retry_at || "") > Date.now())
    && (wasReady || olderStoryAttemptsThisRun < 1)) {
    if (!wasReady) olderStoryAttemptsThisRun += 1;
    try {
      instagramSteps += 1;
      instagramLane = "story";
      const published = await publishInstagramStory(item, itemPath);
      if (!published) {
        item.instagram_story_status = "pending";
      } else {
      item.instagram_story_status = "published";
      item.instagram_story_media_id = published.id;
      item.instagram_story_published_at = new Date().toISOString();
      delete item.instagram_story_error;
      await logAttempt({ file, id: item.id, platform: "instagram_story", status: "published", media_id: published.id });
      console.log(`Published Instagram Story ${file}: ${published.id}`);
      await verifyPublication(item, itemPath, "instagram_story");
      }
    } catch (error) {
      item.instagram_story_status = "failed";
      item.instagram_story_error = error.message;
      if (!(Date.parse(item.instagram_story_retry_at || "") > Date.now())) item.instagram_story_retry_at = new Date(Date.now() + 10 * 60_000).toISOString();
      await logAttempt({ file, id: item.id, platform: "instagram_story", status: "failed", error: error.message });
      console.error(`Instagram Story failed for ${file}: ${error.message}`);
    }
    await save(itemPath, item);
  }

  if (!item.threads_story_status) {
    item.threads_story_status = "not_supported";
    item.threads_story_note = "Threads API publishing supports posts, video posts, image posts, carousels, and replies; a separate Story format is not available through the current publisher.";
    await logAttempt({ file, id: item.id, platform: "threads_story", status: "not_supported", reason: "no_threads_story_publish_endpoint" });
    await save(itemPath, item);
  }

  await deliverThreads(item, itemPath, file);
  await cleanupPublishedMedia(item, itemPath);
}

await compactAttemptLogIfNeeded();

// Report durable queue outcomes after the run, without altering the rules
// used to select or publish anything in this cycle. Budget eligibility can
// be later than the feed-spacing window, particularly after a Story lands.
const reportedDeliveryPolicy = publicationPolicy(queueRecords.map(record => record.item), {
  quota, lastFeedPublishedAt: pacing.last_feed_published_at,
  policyStartedAt: pacing.editorial_pacing_started_at, includeStories: publishInstagramStories
});
const report = {
  checked_at: new Date().toISOString(),
  instagram_auth: { available: instagramAuthAvailable, error: instagramAuthAvailable ? null : instagramAuthError },
  threads_auth: { available: threadsAuthAvailable, error: threadsAuthAvailable ? null : threadsAuthError },
  instagram_cooldown_until: instagramAvailable() ? null : cooldown.until,
  instagram_publishing_quota: quota,
  delivery_policy: reportedDeliveryPolicy,
  instagram_steps: instagramSteps, threads_steps: threadsSteps, facebook_steps: facebookSteps,
  instagram_recovery: recovery,
  threads_interval_seconds: THREADS_PUBLISH_INTERVAL_MS / 1000,
  threads_publishing_quota: threadsQuota,
  instagram_processing_interval_seconds: 120,
  threads_next_eligible_at: lastThreadsTime ? new Date(lastThreadsTime + THREADS_PUBLISH_INTERVAL_MS).toISOString() : null,
  publications: runEvents.filter(event => event.status === "published"),
  failures: runEvents.filter(event => ["failed", "verification_failed"].includes(event.status)),
  note: "A completed workflow is not proof of publication. Only published media IDs confirm delivery."
};
await fs.writeFile(path.join(logsDir, "publisher-health.json"), JSON.stringify(report, null, 2) + "\n");
await fs.writeFile(pacingPath, JSON.stringify({ ...pacing, last_run_at: runStartedAt, last_instagram_lane: instagramLane || pacing.last_instagram_lane }) + "\n");
const summary = `## RapWire delivery result\n\n${report.publications.length} confirmed publication(s).\n\n${quota.blocked ? `Instagram publishing quota blocked: ${quota.usage ?? "unknown"}/${quota.total ?? "unknown"}. Next capacity check ${quota.next_check_at}.\n\n` : ""}${report.instagram_cooldown_until && Date.parse(report.instagram_cooldown_until) > Date.now() ? `Instagram cooldown until ${report.instagram_cooldown_until}.\n\n` : ""}${report.publications.map(x => `- ${x.platform}: ${x.id} — media ID ${x.media_id}`).join("\n")}\n\n${report.failures.map(x => `- FAILURE ${x.platform}: ${x.id}: ${x.error}`).join("\n")}\n\n${report.note}\n`;
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
const policySummary = `\nFeed cadence: at least ${FEED_INTERVAL_MS / 60000} minutes between confirmed posts. Instagram budget: ${reportedDeliveryPolicy.instagram_daily_cap} feed/Story publications per rolling 24 hours; ${reportedDeliveryPolicy.instagram_remaining} slots remaining after this run, ${reportedDeliveryPolicy.reserved_story_slots} reserved for outstanding Stories. Next feed no earlier than: ${report.delivery_policy.next_feed_eligible_at || "when capacity permits"}. Quota and processing may delay publication further.\n`;
console.log(policySummary);
if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, policySummary);
const threadsSummary = `\nThreads: ${THREADS_PUBLISH_INTERVAL_MS / 60000}-minute video publishing cadence, with separate retry checks for in-flight uploads; quota ${threadsQuota.usage ?? "unknown"}/${threadsQuota.total ?? "unknown"}. ${threadsQuota.blocked ? `Held: ${threadsQuota.reason}. Next check ${threadsQuota.next_check_at}.` : "Processing and runner availability can delay delivery."}\n`;
console.log(threadsSummary);
if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, threadsSummary);
if (!instagramAuthAvailable || !threadsAuthAvailable) {
  const authSummary = `\nPlatform credentials: Instagram ${instagramAuthAvailable ? "available" : `offline (${instagramAuthError})`}; Threads ${threadsAuthAvailable ? "available" : `offline (${threadsAuthError})`}. The other platform remains independent and will continue on its next cycle.\n`;
  console.warn(authSummary);
  if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, authSummary);
}
// Delivery errors are persisted on the affected queue item with a retry time.  Do not
// fail the whole scheduled job for a recoverable platform error: a red run used to
// make the watchdog treat normal rate-limit recovery as a stopped publisher.
if (report.failures.length && process.env.PUBLISH_STRICT === "true") process.exitCode = 1;

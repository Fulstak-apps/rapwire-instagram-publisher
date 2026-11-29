import test from 'node:test';
import assert from 'node:assert/strict';
import { publicationPolicy, recoveryPolicy, hasPublishableStoryAsset, isCurrentStoryCandidate } from './publication-policy.mjs';
const now = Date.parse('2026-09-02T15:00:00Z');
const feed = {status:'published',content_type:'video',instagram_media_id:'feed',published_at:new Date(now-30*60000).toISOString(),instagram_story_status:'published',instagram_story_media_id:'story',instagram_story_published_at:new Date(now-5*60000).toISOString()};
const publications=(count,at=now)=>Array.from({length:count},(_,index)=>({status:'published',instagram_media_id:`feed-${index}`,published_at:new Date(at-index*60000).toISOString()}));
test('90-minute boundary uses the feed time, not the more recent Story time', () => {
  const boundary=now+60*60000;
  assert.equal(publicationPolicy([feed],{now:boundary-1}).feed_allowed,false);
  assert.equal(publicationPolicy([feed],{now:boundary}).feed_allowed,true);
});
test('persisted feed timestamp survives missing queue history', () => {
  assert.equal(publicationPolicy([],{now,lastFeedPublishedAt:new Date(now-10*60000).toISOString()}).feed_allowed,false);
});
test('does not reserve a future Story when the only remaining slot can keep feeds moving', () => {
  const pending={...feed,instagram_story_media_id:undefined,instagram_story_status:'pending'};
  const due=now+60*60000+1;
  assert.equal(publicationPolicy([...publications(10,now-300*60000),pending],{now:due,quota:{usage:10,total:100}}).feed_allowed,true);
  assert.equal(publicationPolicy([...publications(8,now-300*60000),pending],{now:due,quota:{usage:8,total:100}}).feed_allowed,true);
});
test('JSON source manifests do not reserve or enter the Instagram Story lane', () => {
  const manifest={status:'published',content_type:'original_editorial_carousel',instagram_media_id:'carousel',story:'queue/source-manifest.json'};
  assert.equal(hasPublishableStoryAsset(manifest),false);
  assert.equal(publicationPolicy([manifest],{now,quota:{usage:0,total:100}}).reserved_story_slots,0);
  assert.equal(hasPublishableStoryAsset({...manifest,story:'media/story.png'}),true);
});
test('downtime backlog reserves only the one older Story a cycle can process', () => {
  const backlog=Array.from({length:20},(_,index)=>({status:'published',content_type:'video',video:`media/${index}.mp4`,instagram_media_id:`old-${index}`,published_at:new Date(now-3*60*60_000).toISOString()}));
  const p=publicationPolicy(backlog,{now,policyStartedAt:new Date(now-60*60_000).toISOString(),quota:{usage:0,total:100}});
  assert.equal(p.reserved_story_slots,1);
  assert.equal(p.feed_allowed,true);
});
test('expired historical videos cannot enter or reserve the Story lane', () => {
  const old={status:'published',content_type:'video',video:'media/old.mp4',instagram_media_id:'old',published_at:new Date(now-25*60*60_000).toISOString()};
  assert.equal(isCurrentStoryCandidate(old,now),false);
  assert.equal(publicationPolicy([old],{now,quota:{usage:0,total:100}}).reserved_story_slots,0);
});
test('one remaining slot can publish a Reel without stranding an older Story', () => {
  const p=publicationPolicy(publications(11,now-2*60*60000),{now,quota:{usage:11,total:100}});
  assert.equal(p.story_allowed,true); assert.equal(p.feed_allowed,true);
  const olderStory={status:'published',content_type:'video',video:'media/older.mp4',instagram_media_id:'older',published_at:new Date(now-2*60*60000).toISOString()};
  assert.equal(publicationPolicy([...publications(10,now-2*60*60000),olderStory],{now,quota:{usage:11,total:100}}).feed_allowed,false);
  assert.equal(publicationPolicy(publications(12),{now,quota:{usage:12,total:100}}).story_allowed,false);
});
test('lower platform limits reduce our budget; duplicate IDs are counted once', () => {
  const p=publicationPolicy([feed,feed],{now,quota:{usage:1,total:100,effective_total:20}});
  assert.equal(p.instagram_usage,2); assert.equal(p.instagram_daily_cap,12);
});
test('published records age out of the rolling budget', () => {
  const old={...feed,published_at:new Date(now-25*3600000).toISOString(),instagram_story_published_at:new Date(now-25*3600000).toISOString()};
  assert.equal(publicationPolicy([old],{now}).instagram_usage,0);
});
test('Meta API quota use and legacy posts do not consume the new editorial budget', () => {
  const legacy={...feed,published_at:new Date(now-30*60000).toISOString()};
  const p=publicationPolicy([legacy],{now:now+90*60000,quota:{usage:24,total:100},policyStartedAt:new Date(now).toISOString()});
  assert.equal(p.instagram_usage,0);
  assert.equal(p.platform_quota_usage,24);
  assert.equal(p.instagram_remaining,12);
});
const authorization={mode:'one-feed-and-story',item_id:'recovery',authorized_at:new Date(now-60000).toISOString(),expires_at:new Date(now+1800000).toISOString()};
const quota={usage:43,total:100,effective_total:50,blocked:false,checked_at:new Date(now).toISOString()};
test('one recovery pair may use confirmed headroom without resetting normal cap', () => {
  const ready={id:'recovery',status:'ready'};
  assert.equal(recoveryPolicy([ready],{authorization,quota,now}).feed_allowed,true);
  assert.equal(publicationPolicy([...publications(10),ready],{quota,now}).feed_allowed,false);
  assert.equal(recoveryPolicy([ready],{authorization,quota,now,lastFeedPublishedAt:new Date(now-60000).toISOString()}).feed_allowed,false);
});
test('recovery never overrides blocked, stale, expired, or insufficient quota', () => {
  const records=[{id:'recovery',status:'ready'}];
  for(const q of [{...quota,blocked:true},{...quota,usage:47},{...quota,checked_at:new Date(now-300000).toISOString()}]) {
    assert.equal(recoveryPolicy(records,{authorization,quota:q,now}).feed_allowed,false);
  }
  assert.equal(recoveryPolicy(records,{authorization:{...authorization,expires_at:new Date(now-1).toISOString()},quota,now}).feed_allowed,false);
});
test('recovery finishes only the named Story and cannot publish a second pair', () => {
  const published={...feed,id:'recovery',instagram_story_media_id:undefined,instagram_story_status:'pending'};
  const p=recoveryPolicy([published],{authorization,quota,now});
  assert.equal(p.feed_allowed,false); assert.equal(p.story_allowed,true);
  assert.equal(recoveryPolicy([{...published,instagram_story_media_id:'done'}],{authorization,quota,now}).story_allowed,false);
  assert.equal(recoveryPolicy([{...published,id:'another'}],{authorization,quota,now}).story_allowed,false);
});

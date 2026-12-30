// ===== 演员官方关系读数（只读）=====
// 背景：官方网页端 /character/{id} 只给 user_relation_info.can_follow，没有「我关注没关注 TA」的态；
// App 侧的演员关注写入被官方账号级风控挡死（103012 hit shark rule、103008 无社区功能），
// 因此 v2.0.2 之后不再提供关注/取关操作，这里只保留「取官方关系读数」一件事：
//   粉丝数 fans、获赞数 digged，用于演员页展示（拿不到返回 null，页面显示 —）。
import { requestJSON } from './api.js';

// GET /api/account/actor/<红果号>/relation → { followedByMe, fans, digged, canFollow }
export async function fetchActorRelation(redId) {
  const id = String(redId || '').trim();
  if (!id) return null;
  try {
    return await requestJSON(`/api/account/actor/${encodeURIComponent(id)}/relation`);
  } catch (_) {
    return null;
  }
}

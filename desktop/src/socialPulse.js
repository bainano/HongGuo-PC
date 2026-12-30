// 收藏 / 点赞的「点按回弹」脉冲：用 Web Animations API，而不是 CSS @keyframes。
//
// 为什么不用 CSS 动画：@keyframes 一旦挂在 .pl-social-btn-on 上就是「一次性播放」，
// 在动画没播完时取消收藏（类名移除）会让动画被强行中止、缩放瞬间跳回 1；
// 再点收藏又从头播一遍，连点时会看到一顿一顿的重播，等于「打断不了」。
//
// WAAPI 的动画可以被 cancel 后用「当前视觉缩放」作为新动画的起点，
// 所以中途反点会从当前那一帧接着往反方向动，既不断帧也不排队。
const runningAnim = new WeakMap();

function readScale(el) {
  let t = '';
  try {
    t = getComputedStyle(el).transform;
  } catch (_) {
    return 1;
  }
  if (!t || t === 'none') return 1;
  const m = t.match(/matrix(3d)?\(([^)]+)\)/);
  if (!m) return 1;
  const n = m[2].split(',').map(Number);
  return Math.sqrt(n[0] * n[0] + n[1] * n[1]) || 1;
}

// on=true 收藏/点赞激活（先压后弹），on=false 取消（快速回缩）
export default function pulseSocialIcon(btn, on) {
  if (!btn || typeof btn.querySelector !== 'function') return;
  const svg = btn.querySelector('svg');
  if (!svg || typeof svg.animate !== 'function') return;

  const from = readScale(svg); // 先量当前帧（含在途动画），作为新动画起点
  const prev = runningAnim.get(svg);
  if (prev) {
    try { prev.cancel(); } catch (_) {}
  }
  // 顺手清掉可能由别处挂上的动画，保证同一图标只有一个脉冲在跑
  if (typeof svg.getAnimations === 'function') {
    svg.getAnimations().forEach((a) => { try { a.cancel(); } catch (_) {} });
  }

  const hover = (() => { try { return btn.matches(':hover'); } catch (_) { return false; } })();
  const rest = hover ? 1.08 : 1;
  const peak = on ? 1.12 : 0.92;

  let anim;
  try {
    anim = svg.animate(
      [
        { transform: `scale(${from})` },
        { transform: `scale(${peak})`, offset: 0.5 },
        { transform: `scale(${rest})` },
      ],
      { duration: on ? 260 : 180, easing: 'cubic-bezier(0.22, 0.9, 0.28, 1.2)', fill: 'none' },
    );
  } catch (_) {
    return;
  }
  runningAnim.set(svg, anim);
  anim.onfinish = () => { if (runningAnim.get(svg) === anim) runningAnim.delete(svg); };
  anim.oncancel = () => { if (runningAnim.get(svg) === anim) runningAnim.delete(svg); };
}

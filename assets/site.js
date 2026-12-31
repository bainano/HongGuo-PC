import { mountParticleRays } from './particle-rays.js';

/* ---------- 粒子光束背景 ---------- */
const rays = document.getElementById('rays');
if (rays) {
  mountParticleRays(rays, {
    color: '#ff6a2b',
    particleColor: '#ffb08a',
    intensity: 1,
    spread: 0.92,
    length: 1.12,
    originX: 0.5,
    angle: 0,
    rayCount: 14,
    particleCount: 9000,
    particleSize: 0.95,
    speed: 0.6,
    sparkle: 1.1,
    hoverRadius: 0.2,
    rippleStrength: 1,
    intro: true
  });
}

/* ---------- 导航滚动态 ---------- */
const nav = document.getElementById('nav');
const onScroll = () => {
  nav.classList.toggle('scrolled', window.scrollY > 10);
};
onScroll();
window.addEventListener('scroll', onScroll, { passive: true });

/* ---------- 海报带 ---------- */
const track = document.getElementById('posterTrack');
if (track) {
  const html = Array.from({ length: 12 }, (_, i) => {
    const n = String(i + 1).padStart(2, '0');
    return `<img src="assets/posters/p${n}.jpg" width="132" height="176" alt="" decoding="async" />`;
  }).join('');
  track.innerHTML = html + html;
}

/* ---------- 界面截图切换 ---------- */
const shots = ['home', 'rank', 'detail', 'player', 'search'];

const shotImg = document.getElementById('shotImg');
const shotFrame = shotImg ? shotImg.closest('.shot-frame') : null;
const tabs = document.querySelectorAll('.tab');

/* 预载其余截图，切换时不闪白 */
shots.forEach((key) => {
  if (key === 'home') return;
  const img = new Image();
  img.src = `assets/shots/${key}.jpg`;
});

tabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    const key = tab.dataset.shot;
    if (!key || tab.classList.contains('active')) return;
    tabs.forEach((t) => {
      t.classList.toggle('active', t === tab);
      t.setAttribute('aria-selected', t === tab ? 'true' : 'false');
    });
    shotFrame.classList.add('switching');
    const next = new Image();
    next.onload = () => {
      shotImg.src = `assets/shots/${key}.jpg`;
      shotImg.alt = `红果短剧 PC ${tab.textContent}`;
      shotImg.width = next.naturalWidth;
      shotImg.height = next.naturalHeight;
      requestAnimationFrame(() => shotFrame.classList.remove('switching'));
    };
    next.src = `assets/shots/${key}.jpg`;
  });
});

/* ---------- 入场动效 ---------- */
const revealables = [
  ...document.querySelectorAll('.sec h2'),
  ...document.querySelectorAll('.card'),
  ...document.querySelectorAll('.dl-row'),
  ...document.querySelectorAll('.shot-frame')
];
revealables.forEach((el) => el.classList.add('rv'));

if ('IntersectionObserver' in window) {
  const io = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('in');
          io.unobserve(entry.target);
        }
      });
    },
    { rootMargin: '0px 0px -8% 0px', threshold: 0.06 }
  );
  revealables.forEach((el) => io.observe(el));
} else {
  revealables.forEach((el) => el.classList.add('in'));
}

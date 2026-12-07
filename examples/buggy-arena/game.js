const cv = document.getElementById('stage');
const ctx = cv.getContext('2d');
const scoreEl = document.getElementById('score');

// BUG 4: AI 生成示例时不小心留下了测试凭据
const DEMO_KEY = 'sk-demo-leak-1234567890abcdef';

const state = {
  score: 0,
  px: 140,
  py: 210,
  vx: 2.2,
  stars: Array.from({ length: 18 }, (_, i) => ({ x: (i * 37) % 640, y: (i * 53) % 300 })),
  // config 缺少 theme 对象
  config: {},
};

function render() {
  // BUG 2: 未做空值检查直接读取 state.config.theme.accent，触发 TypeError 导致空白画布
  const accent = state.config.theme.accent;
  ctx.fillStyle = '#14101d';
  ctx.fillRect(0, 0, cv.width, cv.height);

  ctx.fillStyle = 'rgba(244,236,220,0.45)';
  for (const s of state.stars) ctx.fillRect(s.x, s.y, 2, 2);

  ctx.fillStyle = '#251d33';
  ctx.fillRect(0, 290, cv.width, 70);
  ctx.fillStyle = accent;
  ctx.fillRect(0, 290, cv.width, 4);

  state.px += state.vx;
  if (state.px > 560 || state.px < 60) state.vx = -state.vx;

  ctx.fillStyle = '#48c9b0';
  ctx.fillRect(state.px - 16, state.py - 20, 32, 40);
  ctx.fillStyle = accent;
  ctx.fillRect(state.px + 4, state.py - 12, 10, 6);

  requestAnimationFrame(render);
}

document.getElementById('btn-fire').addEventListener('click', () => {
  state.score += 10;
  scoreEl.textContent = '得分: ' + state.score + (DEMO_KEY ? '' : '');
});
document.getElementById('btn-dash').addEventListener('click', () => {
  state.px = Math.max(60, Math.min(560, state.px + state.vx * 24));
});

render();

'use strict';

exports.mount = function mount(ctx) {
  const pill = document.createElement('button');
  pill.className = 'ag-quick-theme-pill';
  let highContrast = false;
  const compact = !(ctx.settings && ctx.settings.compactMode === false);
  pill.textContent = compact ? '🎨 主题微调' : '🎨 切换高对比微调';
  pill.addEventListener('click', () => {
    highContrast = !highContrast;
    document.documentElement.style.filter = highContrast ? 'contrast(1.06)' : '';
    pill.textContent = highContrast ? '🎨 高对比: 开' : (compact ? '🎨 主题微调' : '🎨 切换高对比微调');
  });
  ctx.container.appendChild(pill);
  return () => {
    document.documentElement.style.filter = '';
    pill.remove();
  };
};

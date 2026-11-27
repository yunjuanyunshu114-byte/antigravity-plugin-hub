'use strict';

exports.mount = function mount(ctx) {
  const el = document.createElement('div');
  el.className = 'ag-hello-badge';
  const label = (ctx.settings && ctx.settings.label) || 'Hub 在线';
  const color = (ctx.settings && ctx.settings.accentColor) || '#7c3aed';
  el.style.borderColor = color;
  el.textContent = `✨ ${label}`;
  ctx.container.appendChild(el);
  return () => el.remove();
};

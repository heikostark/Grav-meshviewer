/**
 * Starts a viewer for every <div class="mesh-viewer">.
 * The settings come from the data attributes that the plugin outputs.
 */
import { createViewer } from './mesh-viewer.js';

const config = (() => {
  try { return JSON.parse(document.getElementById('meshviewer-config')?.textContent ?? '{}'); }
  catch { return {}; }
})();

function setup(el) {
  if (el.dataset.ready) return;
  el.dataset.ready = '1';
  try {
    start(el);
  } catch (e) {
    // e.g. no WebGL: show a message, the other viewers should still start
    console.error(e);
    el.replaceChildren(Object.assign(document.createElement('div'), {
      className: 'mesh-viewer-error', textContent: config.noWebgl || 'WebGL error',
    }));
  }
}

function start(el) {
  const label = el.querySelector('.mesh-viewer-status');
  let timer;

  const viewer = createViewer(el, {
    background: el.dataset.background === 'transparent' ? null : el.dataset.background,
    pointSize: Number(el.dataset.pointSize) || undefined,
    dracoPath: config.dracoPath,
    onStatus: text => {
      if (!label) return;
      label.textContent = text;
      clearTimeout(timer);
      // Hide the "Done" message after a short time
      if (/^Done/.test(text)) timer = setTimeout(() => label.textContent = '', 2500);
    },
  });
  el.meshViewer = viewer;   // access for your own scripts: document.querySelector('.mesh-viewer').meshViewer

  const begin = () => viewer.load(el.dataset.src).catch(() => {});
  if (el.dataset.lazy === '1' && 'IntersectionObserver' in window) {
    const observer = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) { observer.disconnect(); begin(); }
    });
    observer.observe(el);
  } else {
    begin();
  }
}

document.querySelectorAll('.mesh-viewer[data-src]').forEach(setup);

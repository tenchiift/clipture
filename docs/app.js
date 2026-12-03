const triggerBtn = document.getElementById('hero-screenshot-trigger');
const lightboxEl = document.getElementById('screenshot-lightbox');
const closeBtn = document.getElementById('lightbox-close');

function openLightbox() {
  if (!lightboxEl) return;
  lightboxEl.hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeLightbox() {
  if (!lightboxEl) return;
  lightboxEl.hidden = true;
  document.body.style.overflow = '';
}

if (triggerBtn) {
  triggerBtn.addEventListener('click', openLightbox);
}

if (closeBtn) {
  closeBtn.addEventListener('click', closeLightbox);
}

if (lightboxEl) {
  lightboxEl.addEventListener('click', (e) => {
    if (e.target === lightboxEl) {
      closeLightbox();
    }
  });
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && lightboxEl && !lightboxEl.hidden) {
    closeLightbox();
  }
});

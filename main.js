/**
 * main.js — Performance-Optimized
 * Fixes: layout thrashing, passive listeners, RAF throttling, GPU-only transforms
 */

/* ─── Mobile Menu ─────────────────────────────────────────── */
const mobileMenuBtn = document.querySelector('.mobile-menu-btn');
const navLinks      = document.querySelector('.nav-links');

let navOverlay = document.querySelector('.nav-overlay');
if (!navOverlay) {
  navOverlay = document.createElement('div');
  navOverlay.className = 'nav-overlay';
  document.body.appendChild(navOverlay);
}

const closeMenuBtn = document.querySelector('.close-menu-btn');
const mainContent  = document.querySelector('main');

const toggleMenu = (show) => {
  if (!navLinks) return;
  const isOpening = show !== undefined ? show : !navLinks.classList.contains('active');
  if (isOpening) {
    navLinks.classList.add('active');
    if (navOverlay) navOverlay.classList.add('active');
    document.body.classList.add('menu-open');
    if (mobileMenuBtn) {
      mobileMenuBtn.classList.add('active');
      const icon = mobileMenuBtn.querySelector('i');
      if (icon) icon.className = 'fas fa-xmark';
    }
  } else {
    navLinks.classList.remove('active');
    if (navOverlay) navOverlay.classList.remove('active');
    document.body.classList.remove('menu-open');
    if (mobileMenuBtn) {
      mobileMenuBtn.classList.remove('active');
      const icon = mobileMenuBtn.querySelector('i');
      if (icon) icon.className = 'fas fa-bars';
    }
  }
};

if (mobileMenuBtn) mobileMenuBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleMenu(); });
if (closeMenuBtn)  closeMenuBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleMenu(false); });
if (navOverlay)    navOverlay.addEventListener('click', () => toggleMenu(false));

const navItems = document.querySelectorAll('.nav-links a');
navItems.forEach(item => item.addEventListener('click', () => toggleMenu(false)));

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && navLinks && navLinks.classList.contains('active')) {
    toggleMenu(false);
  }
});


/* ─── Scroll Animations (IntersectionObserver) ───────────── */
const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

if (prefersReducedMotion) {
  document.querySelectorAll('.animate').forEach(el => el.classList.add('reveal'));
}

const observer = new IntersectionObserver((entries) => {
  entries.forEach(entry => {
    if (entry.isIntersecting) {
      entry.target.classList.add('reveal');
      // Skill bars — write only inside RAF to avoid forced reflow
      if (entry.target.classList.contains('expertise-item')) {
        const fill = entry.target.querySelector('.skill-progress-fill');
        if (fill) {
          const w = fill.getAttribute('data-width');
          requestAnimationFrame(() => { fill.style.width = w; });
        }
      }
      observer.unobserve(entry.target);
    }
  });
}, { root: null, rootMargin: '0px 0px -10% 0px', threshold: 0.1 });


/* ─── Navbar Scroll (RAF-throttled, GPU class only) ─────── */
const navbar = document.querySelector('.navbar');
let _navRaf = false;
function handleScroll() {
  if (!_navRaf) {
    _navRaf = true;
    requestAnimationFrame(() => {
      // window.scrollY is cheap — doesn't force layout when read inside RAF
      navbar.classList.toggle('scrolled', window.scrollY > 50);
      _navRaf = false;
    });
  }
}
window.addEventListener('scroll', handleScroll, { passive: true });


/* ─── FAQ Accordion — batch read then write to avoid reflow ─ */
const initFAQ = () => {
  const faqItems = document.querySelectorAll('.faq-item');
  faqItems.forEach(item => {
    const question = item.querySelector('.faq-question');
    const answer   = item.querySelector('.faq-answer');
    if (!question || !answer) return;
    question.setAttribute('aria-expanded', item.classList.contains('active') ? 'true' : 'false');
    question.addEventListener('click', () => {
      const isActive = item.classList.contains('active');
      const heights = new Map();
      faqItems.forEach(other => {
        if (other !== item && other.classList.contains('active')) {
          heights.set(other, other.querySelector('.faq-answer').scrollHeight);
        }
      });
      const targetHeight = !isActive ? answer.scrollHeight : 0;

      requestAnimationFrame(() => {
        faqItems.forEach(other => {
          if (other !== item) {
            other.classList.remove('active');
            const q = other.querySelector('.faq-question');
            if (q) q.setAttribute('aria-expanded', 'false');
            const a = other.querySelector('.faq-answer');
            if (a) a.style.maxHeight = null;
          }
        });
        if (!isActive) {
          item.classList.add('active');
          question.setAttribute('aria-expanded', 'true');
          answer.style.maxHeight = targetHeight + 'px';
        } else {
          item.classList.remove('active');
          question.setAttribute('aria-expanded', 'false');
          answer.style.maxHeight = null;
        }
      });
    });
  });
};


/* ─── Global UI (Progress Bar + Back-to-Top) ────────────── */
const initGlobalUI = () => {
  // Progress bar — use transform:scaleX() instead of width (GPU composited)
  if (!document.getElementById('scroll-progress-container')) {
    const pc = document.createElement('div');
    pc.id = 'scroll-progress-container';
    pc.innerHTML = '<div id="scroll-progress-bar"></div>';
    document.body.prepend(pc);
  }

  if (!document.querySelector('.back-to-top')) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'back-to-top';
    btn.innerHTML = '<i class="fas fa-arrow-up"></i>';
    btn.setAttribute('aria-label', 'Back to top');
    document.body.appendChild(btn);
    btn.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
  }
};

initGlobalUI();

const progressBar  = document.getElementById('scroll-progress-bar');
const backToTopBtn = document.querySelector('.back-to-top');
let _scrollRaf = false;

const updateScrollUI = () => {
  if (_scrollRaf) return;
  _scrollRaf = true;
  requestAnimationFrame(() => {
    const winScroll = window.scrollY || document.documentElement.scrollTop;
    const height = document.documentElement.scrollHeight - document.documentElement.clientHeight;
    // GPU-composited: scaleX instead of width
    if (progressBar && height > 0) {
      progressBar.style.transform = `scaleX(${winScroll / height})`;
    }
    if (backToTopBtn) {
      backToTopBtn.classList.toggle('active', winScroll > 400);
    }
    _scrollRaf = false;
  });
};

window.addEventListener('scroll', updateScrollUI, { passive: true });


/* ─── DOMContentLoaded init ─────────────────────────────── */
document.addEventListener('DOMContentLoaded', () => {
  // Observe animated elements (skip hero elements — they're already visible)
  document.querySelectorAll('.animate').forEach(el => observer.observe(el));

  handleScroll();
  initFAQ();
  updateScrollUI();

  // Smooth scroll for anchor links
  document.querySelectorAll('a[href^="#"]').forEach(anchor => {
    anchor.addEventListener('click', function(e) {
      e.preventDefault();
      const el = document.getElementById(this.getAttribute('href').slice(1));
      if (el) el.scrollIntoView({ behavior: 'smooth' });
    });
  });

  // Active nav link highlighting
  const currentPath = window.location.pathname;
  const normalize = (p) => p.replace(/\/index\.html$/, '/').replace(/(.+)\/$/, '$1') || '/';
  const nCurrent = normalize(currentPath);
  navItems.forEach(link => {
    link.classList.remove('active');
    const href = link.getAttribute('href');
    if (!href) return;
    let linkPath;
    try { linkPath = new URL(href, window.location.href).pathname; }
    catch (e) { const a = document.createElement('a'); a.href = href; linkPath = a.pathname; }
    const nLink = normalize(linkPath);
    if (nLink === nCurrent || (nLink !== '/' && nCurrent.startsWith(nLink + '/'))) {
      link.classList.add('active');
    }
  });
});


/* ─── Blog Comment Form ─────────────────────────────────── */
const blogCommentForm = document.getElementById('blogCommentForm');
if (blogCommentForm) {
  blogCommentForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const btn = blogCommentForm.querySelector('button');
    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Sending...';
    const formData = {
      name: document.getElementById('comment-name').value,
      email: document.getElementById('comment-email').value,
      message: '[BLOG COMMENT]: ' + document.getElementById('comment-msg').value,
      phone: 'N/A'
    };
    fetch('https://script.google.com/macros/s/AKfycbwHQNCp53r_-9lnEKM6pXrVuyqtxuqq-5C3tCm8tHJYJYEhJJYN1dryN_PTSZLbo1tA/exec', {
      method: 'POST', mode: 'no-cors', body: JSON.stringify(formData)
    }).then(() => {
      const container = blogCommentForm.parentElement;
      const successMsg = document.createElement('div');
      successMsg.className = 'animate reveal reveal-up';
      successMsg.style.cssText = 'padding:3.5rem 2rem;background:rgba(255,255,255,.02);border:1px solid var(--accent-color);border-radius:24px;text-align:center;margin-top:2rem;';
      successMsg.innerHTML = `<div style="margin-bottom:1.5rem"><i class="fas fa-check-circle" style="font-size:3.5rem;color:var(--accent-color)"></i></div><h3 style="color:#fff;margin-bottom:.8rem;font-size:2rem">Message Received!</h3><p style="color:var(--text-secondary);font-size:1.15rem;max-width:500px;margin:0 auto;line-height:1.6">Your insight has been sent to Mohammad Anshid Ck's inbox.</p>`;
      blogCommentForm.style.display = 'none';
      container.insertBefore(successMsg, blogCommentForm.nextSibling);
    }).catch(() => {
      btn.disabled = false;
      btn.textContent = originalText;
      alert('Something went wrong. Please try again or contact me directly via WhatsApp.');
    });
  });
}

// Global Owl Eye Tracking - only attach when .eye elements exist
const eyes = document.querySelectorAll('.eye');
if (eyes.length > 0) {
  document.addEventListener('mousemove', (e) => {
    eyes.forEach(eye => {
      const rect = eye.getBoundingClientRect();
      const eyeX = rect.left + rect.width / 2;
      const eyeY = rect.top + rect.height / 2;
      const rad = Math.atan2(e.clientY - eyeY, e.clientX - eyeX);
      const distance = Math.min(13, Math.hypot(e.clientX - eyeX, e.clientY - eyeY) / 10);
      const pupilX = distance * Math.cos(rad);
      const pupilY = distance * Math.sin(rad);
      const pupil = eye.querySelector('.pupil');
      if (pupil) {
        pupil.style.transform = `translate(${pupilX}px, ${pupilY}px)`;
      }
    });
  }, { passive: true });
}

/* ─── GA4 / GTM DataLayer Conversion Event Tracking ───────── */
(function initConversionTracking() {
  const DEDUPE_MS = 500;
  const recentEvents = new Map();

  window.trackSiteEvent = function trackSiteEvent(eventName, params, dedupeKey) {
    if (!eventName || typeof eventName !== 'string') return false;
    window.dataLayer = window.dataLayer || [];

    const now = Date.now();
    const key = dedupeKey || `${eventName}|${(params && params.link_url) || ''}|${(params && params.link_source) || ''}`;
    const lastTs = recentEvents.get(key) || 0;
    if (now - lastTs < DEDUPE_MS) {
      return false;
    }
    recentEvents.set(key, now);

    if (recentEvents.size > 50) {
      for (const [k, ts] of recentEvents.entries()) {
        if (now - ts > DEDUPE_MS * 4) recentEvents.delete(k);
      }
    }

    const payload = Object.assign({ event: eventName }, params || {});
    window.dataLayer.push(payload);
    return true;
  };

  function getClickEventName(href) {
    if (!href) return null;
    const lower = href.trim().toLowerCase();
    if (lower.includes('wa.me/') || lower.includes('api.whatsapp.com/')) {
      return 'whatsapp_click';
    }
    if (lower.startsWith('mailto:')) {
      return 'email_click';
    }
    if (lower.startsWith('tel:')) {
      return 'phone_click';
    }
    return null;
  }

  document.addEventListener('click', (e) => {
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;
    const link = target.closest('a[href]');
    if (!link) return;

    const href = link.getAttribute('href') || '';
    const eventName = getClickEventName(href);
    if (!eventName) return;

    const linkText = (link.textContent || link.getAttribute('aria-label') || link.getAttribute('title') || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);

    window.trackSiteEvent(
      eventName,
      {
        link_url: href,
        link_text: linkText,
        link_source: link.closest('.chatbot-widget, #chatbot-container') ? 'chatbot_link'
          : link.classList.contains('float-wa') ? 'floating_whatsapp'
          : link.closest('header') ? 'header'
          : link.closest('footer') ? 'footer'
          : 'page_content',
        page_path: window.location.pathname
      },
      `${eventName}|${href}`
    );
  });
})();


// Native WAAPI & FLIP Motion Primitives (Zero dependencies, 100% interruptible, reduced-motion safe)

const SPRING_SNAPPY_EASING =
  "linear(0, 0.011, 0.043, 0.094, 0.16, 0.237, 0.321, 0.409, 0.496, 0.58, 0.659, 0.731, 0.794, 0.848, 0.893, 0.929, 0.957, 0.978, 0.992, 1.001, 1.006, 1.008, 1.008, 1.006, 1.004, 1.002, 1.001, 1)";

const activeIndicatorAnims = new WeakMap();
const activeChipAnims = new WeakMap();

export function prefersReducedMotion() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function computeClipInset(containerRect, targetRect, radiusPx = 9) {
  const top = Math.max(0, targetRect.top - containerRect.top);
  const left = Math.max(0, targetRect.left - containerRect.left);
  const right = Math.max(0, containerRect.right - targetRect.right);
  const bottom = Math.max(0, containerRect.bottom - targetRect.bottom);
  return `inset(${top.toFixed(1)}px ${right.toFixed(1)}px ${bottom.toFixed(1)}px ${left.toFixed(1)}px round ${radiusPx}px)`;
}

/**
 * Slides the shared Segmented Control pill smoothly to `activeTabEl` using GPU-composited clip-path.
 * Interruptible mid-flight: rapid tab clicks smoothly redirect from the current live rendered frame.
 */
export function syncSegmentedIndicator(tabsEl, activeTabEl, { animate = true } = {}) {
  if (!tabsEl || !activeTabEl) return;
  const indicator = tabsEl.querySelector(".tab-indicator");
  if (!indicator) return;

  const containerRect = tabsEl.getBoundingClientRect();
  const targetRect = activeTabEl.getBoundingClientRect();
  if (containerRect.width <= 0 || targetRect.width <= 0) return;

  const nextClip = computeClipInset(containerRect, targetRect, 9);
  const wasInitialized = tabsEl.classList.contains("has-indicator");
  tabsEl.classList.add("has-indicator");

  const prevAnim = activeIndicatorAnims.get(indicator);
  const currentClip = window.getComputedStyle(indicator).clipPath;

  if (prevAnim) {
    try {
      prevAnim.cancel();
    } catch {
      // ignore
    }
    activeIndicatorAnims.delete(indicator);
  }

  const shouldAnimate = animate
    && wasInitialized
    && !prefersReducedMotion()
    && typeof indicator.animate === "function"
    && currentClip
    && currentClip !== "none"
    && currentClip !== nextClip;

  indicator.style.clipPath = nextClip;

  if (shouldAnimate) {
    try {
      const anim = indicator.animate(
        [{ clipPath: currentClip }, { clipPath: nextClip }],
        {
          duration: 240,
          easing: SPRING_SNAPPY_EASING,
        }
      );
      activeIndicatorAnims.set(indicator, anim);
      anim.onfinish = () => {
        if (activeIndicatorAnims.get(indicator) === anim) {
          activeIndicatorAnims.delete(indicator);
        }
      };
    } catch {
      // fallback to immediate final clipPath already assigned above
    }
  }
}

/**
 * Captures bounding rects of keyed queue chips before DOM re-render for FLIP transitions.
 */
export function captureChipRects(container) {
  const rects = new Map();
  if (!container || prefersReducedMotion()) return rects;
  container.querySelectorAll("[data-qcard]").forEach((el) => {
    const id = el.dataset.qcard;
    if (id) rects.set(id, el.getBoundingClientRect());
  });
  return rects;
}

/**
 * Plays interruptible WAAPI FLIP position transitions on reordered/added queue chips.
 */
export function playFlipChips(container, prevRects) {
  if (!container || prefersReducedMotion() || !prevRects || prevRects.size === 0) return;
  container.querySelectorAll("[data-qcard]").forEach((el) => {
    if (typeof el.animate !== "function") return;
    const id = el.dataset.qcard;
    const prev = prevRects.get(id);

    const running = activeChipAnims.get(el);
    if (running) {
      try { running.cancel(); } catch { /* ignore */ }
      activeChipAnims.delete(el);
    }

    if (prev) {
      const next = el.getBoundingClientRect();
      const dx = prev.left - next.left;
      const dy = prev.top - next.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
      const anim = el.animate(
        [
          { transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)` },
          { transform: "translate3d(0, 0, 0)" },
        ],
        { duration: 240, easing: SPRING_SNAPPY_EASING }
      );
      activeChipAnims.set(el, anim);
    } else {
      const anim = el.animate(
        [
          { opacity: 0, transform: "scale(0.92)" },
          { opacity: 1, transform: "scale(1)" },
        ],
        { duration: 200, easing: SPRING_SNAPPY_EASING }
      );
      activeChipAnims.set(el, anim);
    }
  });
}

export function smoothScrollIntoView(el) {
  if (!el || typeof el.scrollIntoView !== "function") return;
  el.scrollIntoView({
    behavior: prefersReducedMotion() ? "auto" : "smooth",
    block: "center",
  });
}

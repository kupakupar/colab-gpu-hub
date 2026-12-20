// Minimal 1.5px-stroke monochrome SVG icons (SF Symbols aesthetic, inherits currentColor)

function svg(body, cls = "icon") {
  return `<svg class="${cls}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

export const ICONS = {
  bolt: svg('<path d="M9.2 1.8 3.5 9h4.2l-.9 5.2L12.5 7H8.3l.9-5.2Z"/>'),
  lock: svg('<rect x="3.2" y="7" width="9.6" height="6.8" rx="1.8"/><path d="M5.4 7V5a2.6 2.6 0 0 1 5.2 0v2"/>'),
  unlock: svg('<rect x="3.2" y="7" width="9.6" height="6.8" rx="1.8"/><path d="M5.4 7V5a2.6 2.6 0 0 1 5-1"/>'),
  clock: svg('<circle cx="8" cy="8" r="5.8"/><path d="M8 4.8V8l2.2 1.4"/>'),
  sliders: svg('<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/><circle cx="5.5" cy="4.5" r="1.3" fill="currentColor" stroke="none"/><circle cx="10.5" cy="8" r="1.3" fill="currentColor" stroke="none"/><circle cx="6.8" cy="11.5" r="1.3" fill="currentColor" stroke="none"/>'),
  search: svg('<circle cx="7.2" cy="7.2" r="4.6"/><path d="m10.8 10.8 2.9 2.9"/>'),
  stop: svg('<rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" stroke="none"/>'),
  copy: svg('<rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.4"/><path d="M3.5 10.5H3a1.2 1.2 0 0 1-1.2-1.2V3A1.2 1.2 0 0 1 3 1.8h6.3A1.2 1.2 0 0 1 10.5 3v.5"/>'),
  check: svg('<path d="m3.2 8.4 3.1 3.1 6.5-6.8"/>'),
  alert: svg('<path d="M8 2.3 14 13H2L8 2.3Z"/><path d="M8 6.4v3"/><circle cx="8" cy="11.2" r="0.6" fill="currentColor" stroke="none"/>'),
  chevronLeft: svg('<path d="M10 3.5 5.5 8 10 12.5"/>', "icon icon-sm"),
  chevronRight: svg('<path d="M6 3.5 10.5 8 6 12.5"/>', "icon icon-sm"),
  close: svg('<path d="m4.2 4.2 7.6 7.6M11.8 4.2l-7.6 7.6"/>', "icon icon-sm"),
  arrowRight: svg('<path d="M3.5 8h9M9 4.5 12.5 8 9 11.5"/>', "icon icon-sm"),
  relay: svg('<path d="M2.8 6.2h9.4M9.6 3.6 12.2 6.2 9.6 8.8M13.2 10.2H3.8M6.4 7.6 3.8 10.2 6.4 12.8"/>'),
};

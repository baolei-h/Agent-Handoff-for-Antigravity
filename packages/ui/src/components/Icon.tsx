import React from 'react';
import brandMark from '../../../../plugin/assets/logo.svg';

const paths = {
  attachment: 'M8 12.5 14.5 6a3 3 0 0 1 4.2 4.2l-8.1 8.1a5 5 0 0 1-7.1-7.1l8.1-8.1',
  close: 'm6 6 12 12M18 6 6 18',
  image: 'M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM3 17l6-6 4 4 3-3 5 5M8 7h.01',
  thought: 'M9 18h6M10 21h4M8 14a7 7 0 1 1 8 0c-1 .8-1 1.5-1 2H9c0-.5 0-1.2-1-2Z',
  tool: 'M14 6a5 5 0 0 0-6 6L3 17l4 4 5-5a5 5 0 0 0 6-6l-4 3-3-3 3-4Z',
  clock: 'M12 8v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  moon: 'M20 15.5A9 9 0 0 1 8.5 4 9 9 0 1 0 20 15.5Z',
  folder: 'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v10H3V6Z',
  arrow: 'M12 19V5m-6 6 6-6 6 6',
  menu: 'M4 6h16M4 12h16M4 18h16',
  newChat: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM8 12h8m-4-4v8',
  delegate: 'M9 15l6-6m5-3a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM10 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  handoff: 'M4 7h16m-5-5 5 5-5 5M20 17H4m5-5-5 5 5 5',
  panel: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm9 0v16',
  settings: 'M10 3h4l.6 2.3 1.7 1 2.3-.6 2 3.4-1.7 1.7v2.4l1.7 1.7-2 3.4-2.3-.6-1.7 1L14 21h-4l-.6-2.3-1.7-1-2.3.6-2-3.4 1.7-1.7v-2.4L3.4 9.1l2-3.4 2.3.6 1.7-1L10 3ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  workspace: 'm12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5',
  chevron: 'm9 5 7 7-7 7',
  down: 'm5 9 7 7 7-7',
  back: 'M20 12H4m6-6-6 6 6 6',
  more: 'M5 12h.03M12 12h.03M19 12h.03',
  search: 'M15.5 15.5 20 20m-2-9a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z',
  edit: 'm14 5 5 5M4 20l5-1L20 8a2.8 2.8 0 0 0-4-4L5 15l-1 5Z',
  archive: 'M4 8h16v12H4zM3 4h18v4H3zM10 12h4',
  trash: 'M3 6h18M9 6V3h6v3m4 0-1 14H6L5 6m5 4v6m4-6v6',
  refresh: 'M20 10a8 8 0 1 0-.8 6M20 4v6h-6',
  check: 'm5 12 4 4 10-10',
  play: 'm10 8 6 4-6 4V8Zm11 4a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  circle: 'M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z',
  shield: 'm12 3 8 3v6c0 4.5-3.3 7.4-8 9-4.7-1.6-8-4.5-8-9V6l8-3Z',
  alert: 'M12 8v5m0 3h.01m9-4a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  stop: 'M7 7h10v10H7z',
  message: 'M20 5H4v12h4v4l5-4h7V5Z',
  file: 'M6 3h8l4 4v14H6V3Zm8 0v5h4M9 12h6m-6 4h6',
  diff: 'M6 5h6m-3-3v6m5 11h6M3 12h18',
  external: 'M13 4h7v7m0-7-9 9m7 0v7H4V6h7',
  terminal: 'M3 5h18v14H3V5Zm4 4 3 3-3 3m6 0h4',
  forward: 'M4 12h16m-6-6 6 6-6 6',
  star: 'm12 3 2.8 5.8 6.4.9-4.6 4.5 1.1 6.3-5.7-3-5.7 3 1.1-6.3-4.6-4.5 6.4-.9L12 3Z',
};

export function Icon({ name, size = 16 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={paths[name]} />
    </svg>
  );
}

export function BrandMark({ size = 26 }: { size?: number }) {
  return <img className="aha-brand-logo" src={brandMark} width={size} height={size} alt="" />;
}

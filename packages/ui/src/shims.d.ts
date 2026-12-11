interface Window {
  __AHA_VIEW__?: 'workbench' | 'aux' | 'tasks';
}

declare module '*.svg' {
  const url: string;
  export default url;
}

declare module 'dompurify' {
  interface Config {
    ADD_ATTR?: string[];
    ADD_TAGS?: string[];
    FORBID_TAGS?: string[];
    FORBID_ATTR?: string[];
    USE_PROFILES?: { html?: boolean; svg?: boolean; svgFilters?: boolean; mathMl?: boolean };
  }
  interface DOMPurifyStatic {
    sanitize(source: string, config?: Config): string;
  }
  const DOMPurify: DOMPurifyStatic;
  export default DOMPurify;
}

declare module 'highlight.js/lib/languages/*' {
  const language: import('highlight.js').LanguageFn;
  export default language;
}

import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import shell from 'highlight.js/lib/languages/shell';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { Marked } from 'marked';

hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('ts', typescript);
hljs.registerLanguage('tsx', typescript);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('js', javascript);
hljs.registerLanguage('jsx', javascript);
hljs.registerLanguage('python', python);
hljs.registerLanguage('py', python);
hljs.registerLanguage('json', json);
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('sh', bash);
hljs.registerLanguage('zsh', bash);
hljs.registerLanguage('shell', shell);
hljs.registerLanguage('powershell', powershell);
hljs.registerLanguage('ps1', powershell);
hljs.registerLanguage('css', css);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('html', xml);
hljs.registerLanguage('svg', xml);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('md', markdown);
hljs.registerLanguage('yaml', yaml);
hljs.registerLanguage('yml', yaml);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('rust', rust);
hljs.registerLanguage('rs', rust);
hljs.registerLanguage('go', go);
hljs.registerLanguage('java', java);
hljs.registerLanguage('c', c);
hljs.registerLanguage('cpp', cpp);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('ini', ini);
hljs.registerLanguage('toml', ini);
hljs.registerLanguage('dockerfile', dockerfile);

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const EXT_TO_LANG: Record<string, string> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'typescript',
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascript',
  '.py': 'python',
  '.json': 'json',
  '.sh': 'bash',
  '.bash': 'bash',
  '.zsh': 'bash',
  '.ps1': 'powershell',
  '.css': 'css',
  '.html': 'html',
  '.htm': 'html',
  '.xml': 'xml',
  '.svg': 'xml',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.yml': 'yaml',
  '.yaml': 'yaml',
  '.sql': 'sql',
  '.rs': 'rust',
  '.go': 'go',
  '.java': 'java',
  '.c': 'c',
  '.h': 'c',
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.hpp': 'cpp',
  '.diff': 'diff',
  '.patch': 'diff',
  '.ini': 'ini',
  '.toml': 'toml',
  '.dockerfile': 'dockerfile',
};

export function highlightCode(code: string, langOrExt?: string): string {
  const raw = (langOrExt ?? '').trim().toLowerCase();
  const lang = raw.startsWith('.') ? EXT_TO_LANG[raw] : raw.split(/\s+/)[0];
  try {
    if (lang && hljs.getLanguage(lang)) {
      return DOMPurify.sanitize(hljs.highlight(code, { language: lang, ignoreIllegals: true }).value);
    }
    if (code.length < 24_000) {
      return DOMPurify.sanitize(hljs.highlightAuto(code).value);
    }
  } catch {
    // fallback to plain escaped text
  }
  return escapeHtml(code);
}

const mdParser = new Marked({
  gfm: true,
  breaks: true,
});

mdParser.use({
  renderer: {
    code({ text, lang }) {
      const cleanLang = (lang ?? '').trim().split(/\s+/)[0] ?? '';
      const highlighted = highlightCode(text, cleanLang);
      const cls = cleanLang ? `hljs language-${escapeHtml(cleanLang)}` : 'hljs';
      return `<pre><code class="${cls}">${highlighted}</code></pre>`;
    },
  },
});

export function renderMarkdown(source: string): string {
  if (!source) return '';
  try {
    const html = mdParser.parse(source, { async: false }) as string;
    return DOMPurify.sanitize(html, {
      ADD_ATTR: ['target', 'rel', 'class'],
      FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form'],
    });
  } catch {
    return `<p>${escapeHtml(source)}</p>`;
  }
}

export function renderDiffHtml(diffText: string): string {
  if (!diffText.trim()) {
    return '<div class="aha-diff-line aha-diff-meta">(no diff)</div>';
  }
  const lines = diffText.split(/\r?\n/);
  return lines
    .map((line) => {
      let cls = 'aha-diff-line';
      if (line.startsWith('@@')) {
        cls += ' aha-diff-hunk';
      } else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('index ')) {
        cls += ' aha-diff-meta';
      } else if (line.startsWith('+')) {
        cls += ' aha-diff-add';
      } else if (line.startsWith('-')) {
        cls += ' aha-diff-del';
      }
      return `<div class="${cls}">${escapeHtml(line || ' ')}</div>`;
    })
    .join('');
}

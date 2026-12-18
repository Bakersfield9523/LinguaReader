import ePub from 'epubjs';
import * as pdfjs from 'pdfjs-dist';
import type { Book, Chapter, PDFTextItem } from '@/types';
import type { Language } from '@/types';
import { FONT_STACKS, GENERIC_FAMILY_RE } from '@/lib/fonts';
import { BookDB } from './db';
import { splitHrefAnchor, buildChapterId, sliceHtmlByAnchor } from './epubSlice';
import { buildOutlineChapters, type OutlineEntry } from './pdfOutline';
import { createDestPageResolver, createPdfDestAdapter } from './pdfDest';
import { isSameSplitFamily, looksLikeContinuationByContent, pickSectionHtml } from './epubContinuation';

// 导入 worker URL（Vite 会自动处理为静态资源路径）
// @ts-ignore
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

// ============ 上传大小上限 ============
// 整本文件会被 base64 编码后存入本地数据库（IndexedDB），故上限受内存/存储影响。
// 当前设为 500MB；如需更大，请同步评估 base64 膨胀（约 1.33×）与解码开销。
export const MAX_BOOK_SIZE_MB = 500;
const MAX_BOOK_SIZE = MAX_BOOK_SIZE_MB * 1024 * 1024;

// ============ 生成唯一ID ============
function generateId(): string {
  return Date.now().toString(36) + Math.random().toString(36).substr(2);
}

// ============ epub 内相对路径解析 ============
// epub 中 <img src> 是“相对于当前 xhtml 章节文件”的路径，而 zip 内资源键是“相对书籍根目录”的绝对路径。
// 直接用字符串模糊匹配容易漏配（尤其多层 ../、OEBPS 目录、反斜杠、URL 编码）。
// 这里用标准的 posix 路径归一化，把 “章节路径 + 图片相对路径” 解析成 zip 内的绝对键，
// 逻辑与 epub.js 自身的 Path.resolve 一致（参考 Koodo Reader 等成熟阅读器依赖 epub.js 原生资源解析的思路）。
function normalizeBookPath(p: string): string {
  const parts = p.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else out.push('..');
    } else {
      out.push(part);
    }
  }
  return out.join('/');
}

function resolveBookPath(baseHref: string, src: string): string {
  // 反斜杠统一为斜杠；去掉查询串与锚点
  let s = src.replace(/\\/g, '/').split('?')[0].split('#')[0];
  if (!s) return '';
  // 以 / 开头：相对书籍根目录
  if (s.startsWith('/')) return normalizeBookPath(s.slice(1));
  // 否则相对当前章节所在目录（章节 href 本身即“相对 OPF 目录”的路径）
  const idx = baseHref.lastIndexOf('/');
  const baseDir = idx >= 0 ? baseHref.slice(0, idx) : '';
  const combined = baseDir ? baseDir + '/' + s : s;
  return normalizeBookPath(combined);
}

// 把 zip 内“绝对键”转换为“相对 OPF 目录”的路径。
// epub.js 的章节 href 与图片引用都是“相对 OPF 目录”的，因此两边都化成同一基准即可稳健匹配，
// 不依赖于具体目录名（OEBPS/、OPS/、EPUB/ 甚至无子目录都适用）。参考 Koodo Reader 依赖 epub.js 原生
// 资源解析、而非写死目录名的做法。
function opfRelPath(absPath: string, opfDir: string): string {
  let p = absPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const dir = opfDir.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '').toLowerCase();
  if (dir) {
    const prefix = dir + '/';
    if (p.toLowerCase().startsWith(prefix)) {
      p = p.slice(prefix.length);
    }
  }
  return p;
}

// ============ 文件读取工具 ============
function readFileAsArrayBuffer(file: File): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsArrayBuffer(file);
  });
}

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsText(file);
  });
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error('Failed to convert blob to base64'));
    reader.readAsDataURL(blob);
  });
}

function arrayBufferToDataUrl(buffer: ArrayBuffer, mime: string): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize) as unknown as number[]);
  }
  return `data:${mime};base64,` + btoa(binary);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const base64Data = base64.includes(',') ? base64.split(',')[1] : base64;
  const binaryString = atob(base64Data);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes.buffer;
}

function base64ToText(base64: string): string {
  const binaryString = atob(base64.includes(',') ? base64.split(',')[1] : base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

// ============ 文件载荷统一读取（Blob 存储 + 旧 base64 向后兼容） ============
// 新书籍将整本文件以 Blob 直接存入 IndexedDB（原生支持，无 base64 1/3 膨胀、
// 无 JS 逐字节解码开销；getAll 加载时仅拿到 Blob 句柄，不读字节，启动/列表更快）。
// 旧书仍以 base64 字符串存储，这里统一兼容，并在首次打开时迁移为 Blob。
export async function fileDataToArrayBuffer(fd: string | Blob): Promise<ArrayBuffer> {
  if (typeof fd !== 'string') return await fd.arrayBuffer();
  return base64ToArrayBuffer(fd);
}

export async function fileDataToText(fd: string | Blob): Promise<string> {
  if (typeof fd !== 'string') return await fd.text();
  return base64ToText(fd);
}

/**
 * 把一本书的 fileData 规范为 Blob（用于 PDF 渲染路径）。
 * - 已是 Blob：直接返回；
 * - 仍是旧 base64 字符串：解码为 Blob 并异步写回数据库（一次性迁移，不阻塞打开）。
 */
export async function getFileDataAsBlob(book: Book): Promise<Blob> {
  if (typeof book.fileData !== 'string') return book.fileData as Blob;
  const ab = base64ToArrayBuffer(book.fileData);
  const blob = new Blob([ab], { type: book.fileType || 'application/octet-stream' });
  BookDB.update(book.id, { fileData: blob }).catch(() => {});
  return blob;
}

// ============ 默认封面生成 ============
export function generateDefaultCover(title: string, subtitle?: string): string {
  const canvas = document.createElement('canvas');
  canvas.width = 400;
  canvas.height = 600;
  const ctx = canvas.getContext('2d');
  
  if (ctx) {
    // 深色渐变背景
    const gradient = ctx.createLinearGradient(0, 0, 400, 600);
    gradient.addColorStop(0, '#1a1c1f');
    gradient.addColorStop(0.5, '#22262a');
    gradient.addColorStop(1, '#15171a');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, 400, 600);
    
    // 装饰线条
    ctx.strokeStyle = '#e5a349';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(40, 120);
    ctx.lineTo(360, 120);
    ctx.stroke();
    
    // 底部装饰线
    ctx.beginPath();
    ctx.moveTo(40, 480);
    ctx.lineTo(360, 480);
    ctx.stroke();
    
    // 书名 - 自动换行
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    
    const words = title.split(/\s+/);
    let line = '';
    let y = 220;
    const lineHeight = 44;
    const maxWidth = 340;
    ctx.font = 'bold 28px sans-serif';
    
    for (let i = 0; i < words.length; i++) {
      const testLine = line + words[i] + ' ';
      if (ctx.measureText(testLine).width > maxWidth && i > 0) {
        ctx.fillText(line.trim(), 200, y);
        line = words[i] + ' ';
        y += lineHeight;
      } else {
        line = testLine;
      }
    }
    ctx.fillText(line.trim(), 200, y);
    
    // 副标题
    if (subtitle) {
      ctx.fillStyle = '#ffffff60';
      ctx.font = '16px sans-serif';
      ctx.fillText(subtitle, 200, y + 50);
    }
    
    // 底部品牌
    ctx.fillStyle = '#e5a34980';
    ctx.font = '12px sans-serif';
    ctx.fillText('LinguaRead', 200, 540);
  }
  
  return canvas.toDataURL('image/png');
}

// ============ 章节处理：按原始目录顺序保留 ============

// 卷/部 关键词（仅用于标记 type，不过滤）
const VOLUME_PATTERNS = [
  /^part\s+[ivx\d]/i, /^book\s+[ivx\d]/i, /^volume\s+[ivx\d]/i,
  /^(第[一二三四五六七八九十\d]+部分)/i, /^(第[一二三四五六七八九十\d]+卷)/i, /^(第[一二三四五六七八九十\d]+部)/i,
  /^(partie\s+\w)/i, /^(livre\s+\w)/i, /^(tome\s+\w)/i,
  /^(teil\s+\w)/i, /^(buch\s+\w)/i,
];

// 卷首内容关键词（仅用于标记 type，不过滤）
const FRONT_MATTER_PATTERNS = [
  /^copyright/i, /^all rights/i, /^isbn/i, /^acknowledgements?/i,
  /^acknowledgments?/i, /^dedication$/i, /^epigraph$/i, /^foreword$/i,
  /^preface$/i, /^prologue$/i, /^introduction$/i, /^about the author/i,
];

// 附录关键词（仅用于标记 type，不过滤）
const BACK_MATTER_PATTERNS = [
  /^index$/i, /^appendix/i, /^bibliography/i, /^references$/i,
  /^afterword$/i, /^postscript$/i, /^glossary$/i,
];

/**
 * 分类章节类型（仅用于UI标记，不过滤任何章节）
 */
function classifyChapter(title: string): Chapter['type'] {
  if (!title || title.trim().length === 0) return 'section';
  // 目录
  if (/^(contents?|table of contents|toc)$/i.test(title)) return 'frontmatter';
  // 卷/部
  for (const p of VOLUME_PATTERNS) if (p.test(title)) return 'volume';
  // 卷首
  for (const p of FRONT_MATTER_PATTERNS) if (p.test(title)) return 'frontmatter';
  // 附录
  for (const p of BACK_MATTER_PATTERNS) if (p.test(title)) return 'frontmatter';
  return 'chapter';
}

/**
 * 扁平化章节树为数组
 */
function flattenChapters(chapters: Chapter[]): Chapter[] {
  const result: Chapter[] = [];
  for (const ch of chapters) {
    result.push(ch);
    if (ch.children) {
      result.push(...flattenChapters(ch.children));
    }
  }
  return result;
}

/** 把章节 HTML 清洗为纯文本（用于估算字数） */
export function stripHtmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** 按语言统计「文本单元」数：CJK（如日语）按字符，其余按空格分词 */
export function countTextUnits(text: string, lang: string): number {
  if (!text) return 0;
  if (lang === 'ja' || lang === 'zh' || lang === 'ko') {
    const m = text.match(/[぀-ヿ一-鿿]/g);
    return m ? m.length : 0;
  }
  return text.split(/\s+/).filter((w) => w.length > 0).length;
}

// ============ EPUB 解析器（改进版） ============
export class EPUBParser {
  private book: any;
  private resources: Map<string, string> = new Map(); // href -> base64
  private cssResources: Map<string, string> = new Map(); // href -> css text（书籍样式表）
  // 内嵌字体（独立于 resources，避免污染 getCoverUrl 封面识别策略4/5 与松匹配）
  private fontResources: Map<string, string> = new Map(); // href -> data URL
  private fontFaceRules: Map<string, string> = new Map(); // dedupeKey -> @font-face 原文
  private fontCssCache: string | null = null; // getFontCss 缓存（harvest 后失效）
  private lang: Language = 'en';
  private spineHrefSet: Set<string> | null = null; // spine 内所有章节 href（相对 OPF 目录）
  private spineKeyMap: Map<string, string> | null = null; // canonicalKey -> spine 规范 href
  private hrefResolveCache: Map<string, string | null> = new Map(); // 目录 href -> spine href
  // 4.4.18：canonicalKey(文档) -> 该文档内各章锚点，按目录出现顺序。
  // 供切片时确定「下一章边界」：[本锚点, 下一锚点)。一文件一章的书这里不会有记录。
  private docAnchorOrder: Map<string, string[]> = new Map();
  // 4.4.37：被 calibre 等工具拆成多个 spine 文档的同一章（…_split_000 / _split_001），
  // 目录只指向第一个文档。canonicalKey(章 href) -> 续篇 spine href（按 spine 顺序）。
  // 续篇正文并入该章，且**不再**单独生成目录项（旧版会把它们补成 "书名 (2)…(9)"）。
  private spineContinuations: Map<string, string[]> = new Map();

  constructor(arrayBuffer: ArrayBuffer) {
    this.book = ePub(arrayBuffer);
  }

  async init(): Promise<void> {
    await this.book.ready;
  }

  // 设置书籍语言（用于字体栈的日语分栈判断）
  setLanguage(l: Language) {
    this.lang = l;
  }

  // ============ 目录 href → spine href 解析 ============
  // epub.js 的 navigation.toc 直接照搬 nav.xhtml / toc.ncx 里 <a href> 的原文，**不做任何路径解析**；
  // 而 spine 的 href 是「相对 OPF 目录」的路径。当 nav 文档不在 OPF 根目录时
  // （典型：OEBPS/Text/nav.xhtml，其中 href 写成 "book-part1.xhtml"，而 spine 里是 "Text/book-part1.xhtml"），
  // 两者基准不同 → spine.get(href) 恒返回 null → 目录齐全但每一章都是空白页。
  // 这里按 nav/ncx 所在目录做标准相对路径解析，并逐级兜底，保证任何目录结构都能命中 spine。

  /**
   * 归一化键：去掉查询串/锚点、统一斜杠、URL 解码、转小写。
   * 同一个文档在 zip / spine / 目录里可能有编码差异（%20 vs 空格）与大小写差异，
   * 不去重会把同一章节当成两个，从而生成重复章节。
   */
  private canonicalKey(p: string): string {
    let s = String(p || '').replace(/\\/g, '/').split('?')[0].split('#')[0];
    try { s = decodeURIComponent(s); } catch { /* ignore */ }
    return s.toLowerCase();
  }

  /** spine 中所有章节 href（每个文档只保留一个规范 href） */
  private getSpineHrefs(): Set<string> {
    if (this.spineHrefSet) return this.spineHrefSet;
    const set = new Set<string>();
    try {
      const items = this.book?.spine?.items || [];
      for (const it of items) {
        const h = it?.href;
        if (!h) continue;
        set.add(h);
      }
    } catch { /* ignore */ }
    this.spineHrefSet = set;
    return set;
  }

  /** canonicalKey -> spine 规范 href（用于去重匹配，结果缓存） */
  private spineKeys(): Map<string, string> {
    if (this.spineKeyMap) return this.spineKeyMap;
    const m = new Map<string, string>();
    for (const h of this.getSpineHrefs()) {
      const k = this.canonicalKey(h);
      if (!m.has(k)) m.set(k, h);
    }
    this.spineKeyMap = m;
    return m;
  }

  /** 目录文档（nav.xhtml / toc.ncx）所在目录，作为 href 的相对解析基准 */
  private getTocBaseDirs(): string[] {
    const dirs: string[] = [];
    const add = (p?: string | false) => {
      if (!p) return;
      const normalized = String(p).replace(/\\/g, '/').split('?')[0].split('#')[0];
      const idx = normalized.lastIndexOf('/');
      const d = idx >= 0 ? normalized.slice(0, idx + 1) : '';
      if (!dirs.includes(d)) dirs.push(d);
    };
    add(this.book?.packaging?.navPath);
    add(this.book?.packaging?.ncxPath);
    if (!dirs.includes('')) dirs.push('');
    return dirs;
  }

  /** 生成一个 href 的所有可能形态（按命中概率排序） */
  private hrefCandidates(rawHref: string): string[] {
    const clean = (rawHref || '').replace(/\\/g, '/').split('?')[0].split('#')[0];
    if (!clean) return [];
    const out: string[] = [];
    const push = (v: string) => {
      if (!v || out.includes(v)) return;
      // 纯数字的 href 会被 epub.js 的 spine.get 误当成章节序号，必须排除
      if (/^\d+$/.test(v)) return;
      out.push(v);
    };
    push(clean);
    try { push(decodeURIComponent(clean)); } catch { /* ignore */ }
    for (const d of this.getTocBaseDirs()) {
      if (!d) continue;
      push(normalizeBookPath(d + clean));
      try { push(normalizeBookPath(d + decodeURIComponent(clean))); } catch { /* ignore */ }
    }
    return out;
  }

  /** 返回能命中 spine 的 href（相对 OPF 目录），解析失败返回 null */
  private resolveHrefToSpine(rawHref: string): string | null {
    const key = (rawHref || '').split('?')[0].split('#')[0];
    if (!key) return null;
    if (this.hrefResolveCache.has(key)) return this.hrefResolveCache.get(key)!;

    const keys = this.spineKeys();
    const cands = this.hrefCandidates(key);
    let hit: string | null = null;

    // 1) 归一化后直接命中
    for (const c of cands) {
      const k = this.canonicalKey(c);
      if (keys.has(k)) { hit = keys.get(k)!; break; }
    }

    // 2) 路径后缀匹配（应对基准目录不一致）
    if (!hit) {
      const entries = Array.from(keys.entries());
      for (const c of cands) {
        const m = entries.find(([k]) => k.endsWith('/' + this.canonicalKey(c)));
        if (m) { hit = m[1]; break; }
      }
    }

    // 3) basename 兜底
    if (!hit) {
      const base = this.canonicalKey(key).split('/').pop();
      if (base) {
        for (const [k, v] of keys) {
          if (k.split('/').pop() === base) { hit = v; break; }
        }
      }
    }

    this.hrefResolveCache.set(key, hit);
    if (!hit) console.warn('[EPUB] 目录 href 无法解析到 spine:', rawHref);
    return hit;
  }

  getMetadata(): { title: string; author: string } {
    return {
      title: this.book.packaging?.metadata?.title || 'Unknown Book',
      author: this.book.packaging?.metadata?.creator || 'Unknown Author'
    };
  }

  // 从 EPUB 中提取资源文件并转为 base64
  async extractResources(): Promise<void> {
    try {
      // @ts-ignore - access internal archive (JSZip via epub.js)
      const archive = this.book.archive;
      if (!archive || !archive.zip) {
        console.warn('[EPUB] No archive available');
        return;
      }

      // Enumerate all files in the ZIP
      const allFiles = Object.keys(archive.zip.files || {});
      
      // Filter for image and font files
      const imageFiles = allFiles.filter(name => 
        /\.(jpg|jpeg|png|gif|webp|svg|bmp|ico)$/i.test(name)
      );
      
      if (imageFiles.length === 0) {
        console.log('[EPUB] No images found in archive');
      } else {
        console.log(`[EPUB] Found ${imageFiles.length} images in archive`);
      }

      const mimeTypeMap: Record<string, string> = {
        jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
        gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
        bmp: 'image/bmp', ico: 'image/x-icon'
      };

      for (const path of imageFiles) {
        try {
          // Use archive.getBase64() - the official epub.js API
          const ext = path.split('.').pop()?.toLowerCase() || 'png';
          const mimeType = mimeTypeMap[ext] || 'image/png';
          
          // 优先用 JSZip 直接读取“纯 base64”——最可靠，不依赖 getBase64 对路径前缀/返回格式的假设
          let rawData: string | null = null;
          const zipEntry = archive.zip.files[path];
          if (zipEntry) {
            try {
              const arrayBuffer = await zipEntry.async('arraybuffer');
              const bytes = new Uint8Array(arrayBuffer);
              let binary = '';
              for (let i = 0; i < bytes.byteLength; i++) {
                binary += String.fromCharCode(bytes[i]);
              }
              rawData = btoa(binary);
            } catch {
              // 读取失败，下面用 getBase64 兜底
            }
          }

          // 兜底：尝试 getBase64。注意 epub.js 的 getBase64 内部用 url.substr(1) 定位，
          // 要求传入带前导 "/" 的路径；且它返回的是【完整 data URL】。
          if (!rawData && archive.getBase64) {
            try {
              const fixedPath = path.startsWith('/') ? path : '/' + path;
              const result = await archive.getBase64(fixedPath, mimeType);
              if (result && result.startsWith('data:')) {
                rawData = result; // 已是完整 data URL，直接使用
              } else if (result) {
                rawData = result; // 极少数情况返回纯 base64
              }
            } catch {
              // ignore
            }
          }

          if (!rawData) continue;

          // 统一为最终 data URL：若已是 data: 前缀则不再重复包装，避免双重前缀导致图片破图
          const dataUrl = rawData.startsWith('data:') ? rawData : `data:${mimeType};base64,${rawData}`;
          
          // 存储时做大小写与 URL 编码规范化，提升后续匹配命中率
          this.resources.set(path, dataUrl);
          this.resources.set(path.toLowerCase(), dataUrl);

          // 仅文件名（大小写两种）
          const fileName = path.split('/').pop()!;
          this.resources.set(fileName, dataUrl);
          this.resources.set(fileName.toLowerCase(), dataUrl);

          // 去掉 OPF 目录前缀，存为“相对 OPF 目录”的键（与章节 href 同一基准，通用解法，不写死 OEBPS/）
          const opfDir = (this.book?.directory || '').replace(/\\/g, '/').replace(/\/$/, '');
          const relOpf = opfRelPath(path, opfDir);
          if (relOpf && relOpf !== path) {
            this.resources.set(relOpf, dataUrl);
            this.resources.set(relOpf.toLowerCase(), dataUrl);
          }

          // 解码 %20 等 URL 编码后的版本（HTML 里常写成 my%20image.png）
          try {
            const decodedPath = decodeURIComponent(path);
            this.resources.set(decodedPath, dataUrl);
            this.resources.set(decodedPath.toLowerCase(), dataUrl);
            const decodedFile = decodedPath.split('/').pop()!;
            this.resources.set(decodedFile, dataUrl);
            this.resources.set(decodedFile.toLowerCase(), dataUrl);
          } catch {
            // ignore
          }
          
        } catch (e) {
          console.warn('[EPUB] Failed to extract image:', path, e);
        }
      }
      
      // 提取书籍样式表（.css），供章节 <link rel="stylesheet"> 解析后注入阅读器
      const cssFiles = allFiles.filter(name => /\.css$/i.test(name));
      for (const path of cssFiles) {
        try {
          const zipEntry = archive.zip.files[path];
          if (!zipEntry) continue;
          const text = await zipEntry.async('string');
          if (!text) continue;
          const store = (p: string) => {
            if (!p) return;
            this.cssResources.set(p, text);
            this.cssResources.set(p.toLowerCase(), text);
          };
          store(path);
          const fileName = path.split('/').pop()!;
          store(fileName);
          const opfDir = (this.book?.directory || '').replace(/\\/g, '/').replace(/\/$/, '');
          const relOpf = opfRelPath(path, opfDir);
          if (relOpf && relOpf !== path) store(relOpf);
          try {
            const decodedPath = decodeURIComponent(path);
            store(decodedPath);
            store(decodedPath.split('/').pop()!);
          } catch {
            // ignore
          }
        } catch (e) {
          console.warn('[EPUB] Failed to extract css:', path, e);
        }
      }

      // 提取内嵌字体文件（.ttf/.otf/.woff/.woff2），用于恢复书籍自带字体渲染
      // （很多 EPUB 自带字体，但 srcdoc 无 base URL 导致 @font-face 失效，落到中文 Windows 的宋体）
      const fontFiles = allFiles.filter(name => /\.(ttf|otf|woff2?)$/i.test(name));
      const fontMime: Record<string, string> = {
        ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2',
      };
      const FONT_MAX_SINGLE = 2 * 1024 * 1024; // 单文件 ≤ 2MB
      const FONT_MAX_TOTAL = 6 * 1024 * 1024;  // 全书合计 ≤ 6MB（避免内存膨胀）
      let fontTotal = 0;

      for (const path of fontFiles) {
        if (fontTotal >= FONT_MAX_TOTAL) {
          console.warn('[EPUB] 字体总量超限(6MB)，跳过剩余字体');
          break;
        }
        try {
          const zipEntry = archive.zip.files[path];
          if (!zipEntry) continue;
          const arrayBuffer = await zipEntry.async('arraybuffer');
          if (arrayBuffer.byteLength > FONT_MAX_SINGLE) {
            console.warn(`[EPUB] 字体过大跳过 ${path} (${(arrayBuffer.byteLength / 1024 / 1024).toFixed(1)}MB)`);
            continue;
          }
          const ext = path.split('.').pop()?.toLowerCase() || 'ttf';
          const mime = fontMime[ext] || 'font/ttf';
          const dataUrl = arrayBufferToDataUrl(arrayBuffer, mime);
          fontTotal += arrayBuffer.byteLength;

          // 与图片同套规范化键，提升 @font-face url() 命中率
          const storeFont = (p: string) => { if (p) this.fontResources.set(p, dataUrl); };
          const opfDir = (this.book?.directory || '').replace(/\\/g, '/').replace(/\/$/, '');
          const relOpf = opfRelPath(path, opfDir);
          storeFont(path);
          storeFont(path.toLowerCase());
          const fileName = path.split('/').pop()!;
          storeFont(fileName);
          storeFont(fileName.toLowerCase());
          if (relOpf && relOpf !== path) { storeFont(relOpf); storeFont(relOpf.toLowerCase()); }
          try {
            const decodedPath = decodeURIComponent(path);
            storeFont(decodedPath);
            storeFont(decodedPath.toLowerCase());
            const decodedFile = decodedPath.split('/').pop()!;
            storeFont(decodedFile);
            storeFont(decodedFile.toLowerCase());
          } catch { /* ignore */ }
        } catch (e) {
          console.warn('[EPUB] 提取字体失败:', path, e);
        }
      }
      if (fontFiles.length > 0) {
        console.log(`[EPUB] Found ${fontFiles.length} embedded fonts, ${this.fontResources.size} font resource entries`);
      }

      // 预收获：从已提取的 cssResources 中提前收集 @font-face（即便章节尚未处理也能拿到全书字体）
      for (const css of this.cssResources.values()) {
        this.harvestFontFaces(css);
      }

      console.log(`[EPUB] Successfully extracted ${this.resources.size} resource entries, ${this.cssResources.size} css files`);
    } catch (e) {
      console.warn('[EPUB] Failed to extract resources:', e);
    }
  }

  async getCoverUrl(): Promise<string | null> {
    try {
      // 策略1：通过 epub.js 标准 API 获取封面 URL
      const coverUrl = await this.book.coverUrl();
      if (coverUrl) {
        // 在已提取的资源中查找匹配
        for (const [path, base64] of this.resources) {
          if (coverUrl.includes(path) || path.includes(coverUrl)) return base64;
        }
        // 尝试直接 fetch
        try {
          const response = await fetch(coverUrl);
          if (response.ok) {
            const blob = await response.blob();
            return await blobToBase64(blob);
          }
        } catch {
          // fetch 可能对 blob: URL 失败，继续尝试其他策略
        }
      }

      // 策略2：从 OPF manifest 中查找 cover-image 属性
      try {
        const manifest = this.book.packaging?.manifest;
        if (manifest) {
          for (const item of Object.values(manifest) as any[]) {
            if (item.properties === 'cover-image' || item['properties'] === 'cover-image') {
              const href = item.href;
              if (href) {
                // 在已提取的资源中查找
                for (const [path, base64] of this.resources) {
                  if (path.includes(href) || href.includes(path)) return base64;
                }
              }
            }
          }
        }
      } catch {
        // manifest 访问失败，继续
      }

      // 策略3：从 OPF metadata 查找 cover meta 标签
      try {
        const metadata = this.book.packaging?.metadata;
        if (metadata) {
          // epub.js 可能把 meta 存在 metadata 中
          const coverMeta = (metadata as any).cover || (metadata as any)['cover'];
          if (coverMeta && typeof coverMeta === 'string') {
            // coverMeta 是 manifest item id
            const manifest = this.book.packaging?.manifest;
            if (manifest && manifest[coverMeta]) {
              const href = manifest[coverMeta].href;
              for (const [path, base64] of this.resources) {
                if (path.includes(href) || href.includes(path)) return base64;
              }
            }
          }
        }
      } catch {
        // 继续
      }

      // 策略4：在已提取的资源中按文件名查找含 "cover" 的图片
      const coverCandidates: string[] = [];
      const seen = new Set<string>();
      for (const [path, base64] of this.resources) {
        if (seen.has(base64)) continue; // 同一图片不同 key 只记录一次
        seen.add(base64);
        const lowerPath = path.toLowerCase();
        if (lowerPath.includes('cover') && !lowerPath.includes('css') && !lowerPath.includes('js')) {
          coverCandidates.push(path);
        }
      }
      if (coverCandidates.length > 0) {
        // 优先选择 cover.jpg/png，其次含 cover 的
        coverCandidates.sort((a, b) => {
          const aScore = a.toLowerCase().endsWith('cover.jpg') || a.toLowerCase().endsWith('cover.png') ? 0 : 1;
          const bScore = b.toLowerCase().endsWith('cover.jpg') || b.toLowerCase().endsWith('cover.png') ? 0 : 1;
          return aScore - bScore;
        });
        return this.resources.get(coverCandidates[0]) || null;
      }

      // 策略5：如果资源中只有少量图片，取第一张作为封面
      const uniqueImages: string[] = [];
      const seen2 = new Set<string>();
      for (const [path, base64] of this.resources) {
        if (seen2.has(base64)) continue;
        seen2.add(base64);
        uniqueImages.push(path);
      }
      if (uniqueImages.length === 1) {
        return this.resources.get(uniqueImages[0]) || null;
      }

      return null;
    } catch (e) {
      console.warn('Failed to get cover:', e);
      return null;
    }
  }

  async getChapters(): Promise<Chapter[]> {
    try {
      const navigation = await this.book.loaded.navigation;

      if (navigation && navigation.toc && navigation.toc.length > 0) {
        // 直接按TOC原始顺序和层级结构构建章节树，不过滤任何条目
        let globalIdx = 0;
        // 4.4.18：id 去重集。键是「文档 + 锚点」——同一份 shard 的不同锚点是**不同章节**，
        // 绝不能合并（旧版按文档去重会把 Introduction / Chapter I / Chapter II 全吃掉）。
        const seenIds = new Set<string>();
        this.docAnchorOrder.clear();

        const buildTree = (items: any[], level: number): Chapter[] => {
          const result: Chapter[] = [];
          for (const item of items) {
            if (!item.label) continue;
            // 目录里的 href 是相对 nav/ncx 文档的，必须解析成 spine href 才能取到正文。
            // ⚠️ 只解析「文档部分」：锚点必须原样保留，否则同一 shard 内多章会塌成同一条。
            const rawHref: string = item.href || '';
            const { docPart, anchor } = splitHrefAnchor(rawHref);
            const href = docPart ? (this.resolveHrefToSpine(docPart) || docPart) : '';
            const id = href ? buildChapterId(href, anchor) : `ch-${globalIdx}`;

            // 真重复（同文档 + 同锚点）才丢弃；不同锚点是不同章节，保留
            if (seenIds.has(id)) continue;
            seenIds.add(id);

            // 记录该文档内锚点顺序，供内容切片确定下一章边界
            if (href && anchor) {
              const key = this.canonicalKey(href);
              const list = this.docAnchorOrder.get(key) || [];
              if (!list.includes(anchor)) list.push(anchor);
              this.docAnchorOrder.set(key, list);
            }

            const ch: Chapter = {
              id,
              title: item.label.trim() || `Section ${globalIdx + 1}`,
              index: globalIdx++,
              href: href || undefined,
              anchor: href ? anchor : undefined,
              level,
              type: classifyChapter(item.label),
              isFrontMatter: classifyChapter(item.label) === 'frontmatter',
            };
            // 递归处理子项（保留原始层级）
            if (item.subitems && item.subitems.length > 0) {
              ch.children = buildTree(item.subitems, level + 1);
            }
            result.push(ch);
          }
          return result;
        };

        const treeChapters = buildTree(navigation.toc, 0);
        if (treeChapters.length > 0) {
          return await this.appendMissingSpineChapters(treeChapters, globalIdx);
        }
      }

      // fallback: 从 spine 获取
      const spine = this.book.spine;
      if (spine && spine.items) {
        const spineChapters: Chapter[] = [];
        spine.items.forEach((item: any, index: number) => {
          spineChapters.push({
            id: item.href || `chapter-${index}`,
            title: `Section ${index + 1}`,
            index: index,
            href: item.href,
            level: 0,
            type: 'chapter' as const,
          });
        });
        return spineChapters;
      }
    } catch (e) {
      console.warn('Failed to get chapters:', e);
    }

    return [];
  }

  /**
   * 目录不完整时的兜底：把 spine 中**没有被任何目录条目覆盖**的文档补成章节。
   *
   * 背景：不少 EPUB（尤其 calibre 早期版本转出的老书）目录只有一条 "Start"，
   * 正文全部躺在 spine 里却不在目录中。只按目录建章节 → 整本书"只剩封面"。
   * 以 spine 为基准补全可以保证任何一本书的正文都不会丢。
   */
  private async appendMissingSpineChapters(chapters: Chapter[], startIndex: number): Promise<Chapter[]> {
    try {
      const spineHrefs: string[] = ((this.book?.spine?.items as any[]) || [])
        .map((it: any) => it?.href)
        .filter((h: any) => !!h);
      if (spineHrefs.length === 0) return chapters;

      // 4.4.37：canonicalKey(spine 文档) -> 以该文档为起点的目录章节。
      // ⚠️ 旧版只算 covered 集合、然后把每个缺失文档都补成新章节 —— 对「一章被拆成
      // 多个 spine 文档」的书（calibre 的 …_split_000 / …_split_001），split_001 不在
      // 目录里 → 被补成新章，deriveChapterTitle 取到 <title>=书名 → 目录里冒出一串
      // "The White Tiger (2)…(9)"，而真正章节正文其实躺在 split_001 里。
      const chapterByKey = new Map<string, Chapter>();
      const collect = (list: Chapter[]) => {
        for (const c of list) {
          if (c.href) {
            const key = this.canonicalKey(this.resolveHrefToSpine(c.href) || c.href);
            if (!chapterByKey.has(key)) chapterByKey.set(key, c);
          }
          if (c.children && c.children.length > 0) collect(c.children);
        }
      };
      collect(chapters);

      const missingKeys = new Set<string>();
      const missing: string[] = [];
      for (const h of spineHrefs) {
        const key = this.canonicalKey(h);
        if (chapterByKey.has(key)) continue;
        if (missingKeys.has(key)) continue;
        missingKeys.add(key);
        missing.push(h);
      }
      if (missing.length === 0) return chapters;

      // 目录只有一条（典型：只有 "Start" 的老书）时绝不做续篇合并：
      // 否则所有 spine 文档都会被并进那一章，整本书塌成一个大章节。
      const allowMerge = flattenChapters(chapters).length > 1;

      // 上限保护：极端情况（每页一个 spine 文件的大部头）不无限补章节
      const MAX_APPEND = 1000;
      // 取标题要解压文档，只给前若干个取名，避免导入变慢
      const MAX_TITLE_LOOKUP = 60;
      let lookupBudget = MAX_TITLE_LOOKUP;
      let appended = 0;
      console.log(`[EPUB] 目录缺失 ${missing.length} 个 spine 文档，正在补全/合并`);

      let idx = startIndex;
      const seenTitles = new Set<string>();
      for (const ch of flattenChapters(chapters)) seenTitles.add(ch.title.trim().toLowerCase());
      for (const ch of chapters) seenTitles.add(ch.title.trim().toLowerCase());

      // 按 spine 顺序走：未覆盖文档若与上一个文档同属一章（分卷续篇），并入该章正文；
      // 否则沿用旧逻辑补成新章节。
      let prevHref: string | null = null;
      let prevChapter: Chapter | null = null;

      for (const href of spineHrefs) {
        const key = this.canonicalKey(href);
        const own = chapterByKey.get(key);
        if (own) {
          prevHref = href;
          prevChapter = own;
          continue;
        }
        if (!missingKeys.has(key)) continue;
        missingKeys.delete(key);

        if (allowMerge && prevChapter && prevHref && (await this.isContinuationOf(href, prevHref))) {
          this.addContinuation(prevChapter.href, href);
          prevHref = href;
          continue;
        }

        if (appended >= MAX_APPEND) break;
        const fallback = `Section ${idx + 1}`;
        let title = fallback;
        if (lookupBudget > 0) {
          lookupBudget--;
          title = await this.deriveChapterTitle(href, fallback);
        }
        // 重名去重，避免目录里出现一串同名条目
        let finalTitle = title;
        let n = 2;
        while (seenTitles.has(finalTitle.trim().toLowerCase())) {
          finalTitle = `${title} (${n++})`;
        }
        seenTitles.add(finalTitle.trim().toLowerCase());

        const added: Chapter = {
          id: href,
          title: finalTitle,
          index: idx++,
          href,
          level: 0,
          type: classifyChapter(finalTitle),
          isFrontMatter: classifyChapter(finalTitle) === 'frontmatter',
        };
        chapters.push(added);
        appended++;
        prevHref = href;
        prevChapter = added;
      }

      return chapters;
    } catch (e) {
      console.warn('[EPUB] 补全缺失章节失败:', e);
      return chapters;
    }
  }

  /** 记录「续篇 spine 文档」归属于某一章（按 spine 顺序）。 */
  private addContinuation(chapterHref: string | undefined, continuationHref: string): void {
    if (!chapterHref) return;
    const key = this.canonicalKey(this.resolveHrefToSpine(chapterHref) || chapterHref);
    const list = this.spineContinuations.get(key) || [];
    if (!list.includes(continuationHref)) list.push(continuationHref);
    this.spineContinuations.set(key, list);
  }

  /**
   * 判断 href 是否只是 prevHref 的「续篇分卷」，而不是独立的一章。
   *
   * 判据（满足其一即可）：
   *  1. 文件名同源：`xxx_split_000` / `xxx_split_001`、`xxx_part1` / `xxx_part2` 这类
   *     calibre 拆卷命名；
   *  2. 内容无自己的标题（没有 h1~h4），且 `<title>` 等于书名或与前一个文档相同
   *     —— 续篇是从正文中间切开的段落流，不会重复章标题。
   */
  private async isContinuationOf(href: string, prevHref: string): Promise<boolean> {
    // 命名判据：_split_000 / _split_001、part1 / part2 同源拆卷
    if (isSameSplitFamily(href, prevHref)) return true;

    try {
      const raw = await this.readZipText(href);
      if (!raw) return false;
      const head = raw.length > 200000 ? raw.slice(0, 200000) : raw;
      const prevRaw = await this.readZipText(prevHref);
      const prevHead = prevRaw ? (prevRaw.length > 200000 ? prevRaw.slice(0, 200000) : prevRaw) : null;
      const bookTitle = String(this.book?.packaging?.metadata?.title || '');
      // 内容判据：无自有 h1~h4 标题，且 <title> 等于书名或与上一文档相同
      return looksLikeContinuationByContent(head, prevHead, bookTitle);
    } catch {
      return false;
    }
  }

  /** 按「相对 OPF 目录」的 href 读取 zip 内原文（用于给目录缺失的章节取标题） */
  private async readZipText(href: string): Promise<string | null> {
    try {
      const archive = this.book?.archive;
      const files = archive?.zip?.files;
      if (!files) return null;
      const key = href.split('?')[0].split('#')[0];
      if (!key) return null;

      const dir = (this.book?.directory || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
      const direct = [key, dir ? dir + '/' + key : ''].filter(Boolean);
      for (const c of direct) {
        const e = files[c] || files[c.toLowerCase()];
        if (e) return await e.async('string');
      }
      // 大小写 / 前缀兜底
      const lower = key.toLowerCase();
      for (const k of Object.keys(files)) {
        const lk = k.toLowerCase();
        if (lk === lower || lk.endsWith('/' + lower)) return await files[k].async('string');
      }
    } catch {
      // ignore
    }
    return null;
  }

  /** 从章节文档里取一个可读标题：<h1>~<h4> 优先，其次 <title> */
  private async deriveChapterTitle(href: string, fallback: string): Promise<string> {
    const decodeEntities = (s: string) =>
      s.replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&apos;|&#39;/gi, "'")
        .replace(/\s+/g, ' ')
        .trim();

    try {
      const raw = await this.readZipText(href);
      if (!raw) return fallback;
      const head = raw.length > 400000 ? raw.slice(0, 400000) : raw;

      const h = head.match(/<h[1-4][^>]*>([\s\S]*?)<\/h[1-4]>/i);
      if (h) {
        const t = decodeEntities(h[1]);
        if (t && t.length > 0 && t.length <= 120) return t;
      }
      const t = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      if (t) {
        const s = decodeEntities(t[1]);
        if (s && s.length > 0 && s.length <= 120) return s;
      }
    } catch {
      // ignore
    }
    return fallback;
  }

  /**
   * 用原始 zip 文本为缺失 wordCount 的章节估算字数（轻量，无 DOM 解析），写回 chapters[].wordCount。
   * 仅在打开书后的后台任务调用一次（之后靠持久化），返回是否有变更。
   * ⚠️ 不要挂到 getChapters()（每次开书都会跑，会拖慢开书）；也不要用 getAllContent()（processHTML 太重）。
   */
  async estimateAllWordCounts(chapters: Chapter[], lang: string): Promise<boolean> {
    let changed = false;
    const fill = async (list: Chapter[]): Promise<void> => {
      for (const c of list) {
        if (c.children && c.children.length > 0) await fill(c.children);
        if (c.wordCount != null || !c.href) continue;
        // 4.4.18：带锚点的章节只是 shard 的一个片段，按整篇 zip 文本统计会偏大，
        // 且同一 shard 内多章会得到同一个字数（进度加权失真）。
        // 交给 fillFromLoadedContent / 打开章节时的懒计算，按切片后的真实内容统计。
        if (c.anchor) continue;
        try {
          const raw = await this.readZipText(c.href);
          if (!raw) continue;
          let text = stripHtmlToText(raw);
          // 4.4.37：续篇 spine 文档（…_split_001 等）的文字并入该章，字数才准
          const conts = this.spineContinuations.get(this.canonicalKey(this.resolveHrefToSpine(c.href) || c.href)) || [];
          for (const cont of conts) {
            const contRaw = await this.readZipText(cont);
            if (contRaw) text += '\n' + stripHtmlToText(contRaw);
          }
          const n = countTextUnits(text, lang);
          if (n > 0) { c.wordCount = n; changed = true; }
        } catch {
          // ignore
        }
      }
    };
    await fill(chapters);
    return changed;
  }

  // 获取章节 HTML 内容（直接渲染，保留图片和格式）
  // 返回 { html: 清洗后的章节 HTML, css: 该章节涉及的书籍样式表（含内联与外部 link） }
  async getChapterContent(href: string, anchor?: string): Promise<{ html: string; css: string }> {
    try {
      return await this.loadRawContent(href, anchor);
    } catch (e) {
      console.error('Error loading chapter:', e);
      return { html: '', css: '' };
    }
  }

  // 加载单个 href 的原始 HTML 内容（保留图片和格式）
  private async loadRawContent(href: string, anchor?: string): Promise<{ html: string; css: string }> {
    try {
      // 目录 href 与 spine href 基准可能不同，逐个候选尝试，直到 spine.get 命中
      const resolved = this.resolveHrefToSpine(href);
      const ordered = resolved
        ? [resolved, ...this.hrefCandidates(href).filter(c => c !== resolved)]
        : this.hrefCandidates(href);

      let item: any = null;
      for (const cand of ordered) {
        try {
          const got = await this.book.spine.get(cand);
          if (got) { item = got; break; }
        } catch {
          // ignore，继续下一个候选
        }
      }

      if (!item) {
        try {
          const section = await this.book.section?.(resolved || href);
          if (section) {
            const html = this.sectionHtml(section) || (section.textContent || '');
            return await this.withContinuations(this.processHTML(html, resolved || href), resolved || href);
          }
        } catch (e) {
          // ignore
        }
        console.warn('[EPUB] 章节内容加载失败（所有候选路径均未命中 spine）:', href);
        return { html: '', css: '' };
      }

      await item.load(this.book.load.bind(this.book));

      // 图片/CSS 相对路径要按「章节真实所在的目录」解析，因此用解析后的 href 作为 base
      const baseHref = resolved || item.href || href;

      // ⚠️ 4.4.37 修复：epubjs 0.3.93 里 Section.output 是**字符串**属性（render() 后才赋值），
      // 不是函数；原写法 `typeof item.output === 'function' ? item.output() : ''` 恒返回 ''，
      // 实际内容一直走 XMLSerializer 兜底分支 —— 该分支早退，曾导致续篇合并（withContinuations）
      // 完全不生效（表现：目录只剩 13 章但章节里还是只有标题页）。
      // 现在统一用 sectionHtml() 取 HTML，两条路径都过 withContinuations。
      const html = this.sectionHtml(item);
      if (!html) return { html: '', css: '' };

      // 4.4.18：同一份 shard 内有多章时，只取 [本锚点, 下一锚点) 这一段，
      // 否则每条目录都会渲染整篇 shard（表现为「多条指向同一章」）。
      let finalHtml = html;
      if (anchor) {
        const order = this.docAnchorOrder.get(this.canonicalKey(baseHref)) || [];
        const i = order.indexOf(anchor);
        const next = i >= 0 ? order[i + 1] : undefined;
        // 切片失败（锚点不存在/边界异常）时回退整篇，表现永不差于修复前
        finalHtml = sliceHtmlByAnchor(html, anchor, next) ?? html;
      }

      return await this.withContinuations(this.processHTML(finalHtml, baseHref), baseHref);
    } catch (e) {
      console.warn('Error loading raw content:', href, e);
      return { html: '', css: '' };
    }
  }

  /**
   * 4.4.37：把「续篇 spine 文档」（如 calibre 拆卷的 …_split_001）的正文接在章节正文之后。
   * 续篇不单独出现在目录里，但它的文字必须能读到。
   */
  private async withContinuations(
    main: { html: string; css: string },
    baseHref: string,
  ): Promise<{ html: string; css: string }> {
    const conts = this.spineContinuations.get(this.canonicalKey(baseHref));
    if (!conts || conts.length === 0) return main;

    let html = main.html;
    let css = main.css;
    for (const contHref of conts) {
      const part = await this.loadSpinePart(contHref);
      if (part.html) html += `\n${part.html}`;
      if (part.css) css += `\n${part.css}`;
    }
    return { html, css };
  }

  /** 读取单个 spine 文档 → 处理后的 HTML + CSS（不追续篇，避免递归） */
  private async loadSpinePart(href: string): Promise<{ html: string; css: string }> {
    try {
      const resolved = this.resolveHrefToSpine(href);
      const ordered = resolved
        ? [resolved, ...this.hrefCandidates(href).filter(c => c !== resolved)]
        : this.hrefCandidates(href);
      let item: any = null;
      for (const cand of ordered) {
        try {
          const got = await this.book.spine.get(cand);
          if (got) { item = got; break; }
        } catch {
          // ignore
        }
      }
      if (!item) return { html: '', css: '' };
      await item.load(this.book.load.bind(this.book));
      const html = this.sectionHtml(item);
      if (!html) return { html: '', css: '' };
      return this.processHTML(html, resolved || item.href || href);
    } catch (e) {
      console.warn('[EPUB] 续篇文档加载失败:', href, e);
      return { html: '', css: '' };
    }
  }

  /**
   * 取已 load 的 epubjs Section 的原始 HTML 字符串。
   * 兼容两种 epubjs：`output` 可能是字符串（0.3.93，需 render 后赋值）或函数；
   * 都取不到时回退序列化 `item.contents`（0.3.93 里是 documentElement）。
   */
  private sectionHtml(item: any): string {
    return pickSectionHtml(item, () => {
      const frag = item?.contents;
      return frag ? new XMLSerializer().serializeToString(frag) : '';
    });
  }

  /**
   * 按“相对当前章节”的 href 直接读取 EPUB 内任意资源文件的原始文本（用于脚注/尾注跨文件跳转）。
   * 例如脚注链接 notes.xhtml#note1：href='notes.xhtml#note1'，baseHref=当前章节路径，
   * 解析出 notes.xhtml 的真实 zip 路径后从 JSZip 读取原文（不做 processHTML，保留原始结构以便按 id 定位）。
   */
  async getResourceRaw(href: string, baseHref: string): Promise<string | null> {
    try {
      const archive = this.book.archive;
      if (!archive || !archive.zip) return null;
      const target = href.split('#')[0];
      let resolved = resolveBookPath(baseHref, target);
      if (!resolved) return null;
      let entry = archive.zip.files[resolved] || archive.zip.files[resolved.toLowerCase()];
      if (!entry) {
        // 兜底：按文件名（basename）在 zip 中匹配（应对链接用 OPF 绝对路径、zip 键大小写不一等情况）
        const base = resolved.split('/').pop()?.toLowerCase();
        if (base) {
          for (const key of Object.keys(archive.zip.files)) {
            const k = key.toLowerCase();
            if (k === base || k.endsWith('/' + base)) { entry = archive.zip.files[key]; break; }
          }
        }
      }
      if (!entry) return null;
      return await entry.async('string');
    } catch (e) {
      console.warn('[EPUB] getResourceRaw failed:', href, e);
      return null;
    }
  }

  /**
   * 处理 HTML：清理危险标签，替换图片 src 为 base64
   * 保留所有原始格式、样式、布局
   */
  private processHTML(html: string, baseHref?: string): { html: string; css: string } {
    if (!html) return { html: '', css: '' };

    const temp = document.createElement('div');
    temp.innerHTML = html;

    // 收集书籍自带 CSS（内联 <style> 与外部 <link rel="stylesheet">），
    // 稍后作用域化注入阅读器。若不收集，角标/引用等靠 class 定义的小字号排版会丢失。
    let bookCss = '';
    temp.querySelectorAll('style').forEach(el => {
      bookCss += '\n' + (el.textContent || '');
      el.remove();
    });
    temp.querySelectorAll('link').forEach(el => {
      const rel = (el.getAttribute('rel') || '').toLowerCase();
      const href = el.getAttribute('href') || '';
      const isSheet = rel.includes('stylesheet') || /\.css(\?|$)/i.test(href);
      if (isSheet) {
        const cssText = this.getCssResource(href, baseHref);
        if (cssText) bookCss += '\n' + cssText;
        el.remove();
      }
    });
    if (bookCss) {
      bookCss = this.harvestFontFaces(bookCss); // 剥离 @font-face（避免每章带一份），存入全书记规则
      bookCss = this.withLatinFallback(bookCss); // 把裸通用族替换为拉丁字体栈，避免落到中文宋体
      bookCss = this.replaceResourceUrls(bookCss, baseHref); // 图片等 url() -> base64
    }

    // 移除危险标签（style/link 已上方收集并处理）
    temp.querySelectorAll('script, nav, iframe, object, embed, base').forEach(el => el.remove());

    // XSS 防护：移除所有 on* 事件处理器属性
    temp.querySelectorAll('*').forEach(el => {
      // 收集要删除的属性（不能在遍历中直接删除）
      const attrsToRemove: string[] = [];
      for (let i = 0; i < el.attributes.length; i++) {
        const attr = el.attributes[i];
        // 移除所有 on* 事件属性
        if (attr.name.toLowerCase().startsWith('on')) {
          attrsToRemove.push(attr.name);
        }
        // 移除 javascript: 协议的 href/src
        if ((attr.name === 'href' || attr.name === 'src' || attr.name === 'xlink:href') &&
            attr.value.trim().toLowerCase().startsWith('javascript:')) {
          attrsToRemove.push(attr.name);
        }
      }
      attrsToRemove.forEach(name => el.removeAttribute(name));
    });

    // 处理图片：替换 src 为 base64
    temp.querySelectorAll('img').forEach((img) => {
      let src = img.getAttribute('src') || '';
      // srcset 兜底：没有 src 时退而使用 srcset 的第一张
      if (!src) {
        const srcset = img.getAttribute('srcset') || '';
        const first = srcset.split(',').map(s => s.trim().split(/\s+/)[0]).find(Boolean);
        if (first) {
          src = first;
          img.setAttribute('src', first);
        }
      }
      if (!src) return;

      // 尝试用 base64 替换 src（传入章节基准路径以正确解析相对引用）
      const base64 = this.findResourceBase64(src, baseHref);
      if (base64) {
        img.setAttribute('src', base64);
      }
      // 无论是否替换成功，都添加合适的样式
      img.style.maxWidth = '100%';
      img.style.height = 'auto';
      img.style.display = 'block';
      img.style.margin = '1em auto';
    });

    // 处理 SVG 中的 image 标签
    temp.querySelectorAll('svg image').forEach((img) => {
      let href = img.getAttribute('href') || img.getAttribute('xlink:href') || '';
      if (!href) return;
      const base64 = this.findResourceBase64(href, baseHref);
      if (base64) {
        img.setAttribute('href', base64);
        // Remove xlink:href if present
        img.removeAttribute('xlink:href');
      }
    });

    // 处理背景图片
    temp.querySelectorAll('[style*="url("]').forEach((el) => {
      const style = el.getAttribute('style') || '';
      const newStyle = this.replaceResourceUrls(style, baseHref);
      if (newStyle !== style) {
        el.setAttribute('style', newStyle);
      }
    });

    // 处理 <image> 标签（SVG 的 image 元素）
    temp.querySelectorAll('image').forEach((img) => {
      let href = img.getAttribute('href') || img.getAttribute('xlink:href') || '';
      if (!href) return;
      const base64 = this.findResourceBase64(href, baseHref);
      if (base64) {
        img.setAttribute('href', base64);
        img.removeAttribute('xlink:href');
      }
    });

    return { html: temp.innerHTML, css: bookCss };
  }

  /**
   * 根据 <link href> 解析并返回书籍样式表文本（从 cssResources 中查找）
   */
  private getCssResource(href: string, baseHref?: string): string | null {
    if (!href) return null;
    if (href.startsWith('data:') || href.startsWith('http') || href.startsWith('blob:')) return null;

    const candidates: string[] = [];
    const add = (s: string) => {
      if (!s) return;
      candidates.push(s);
      try { candidates.push(decodeURIComponent(s)); } catch { /* ignore */ }
      const lower = s.toLowerCase();
      candidates.push(lower);
      try { candidates.push(decodeURIComponent(lower)); } catch { /* ignore */ }
    };
    add(href);
    const stripped = href.replace(/^(\.\.\/)+/, '');
    if (stripped !== href) add(stripped);
    const file = href.split('/').pop() || '';
    if (file) add(file);
    if (baseHref) {
      const resolved = resolveBookPath(baseHref, href);
      if (resolved) add(resolved);
    }

    for (const c of candidates) {
      if (this.cssResources.has(c)) return this.cssResources.get(c)!;
    }

    // basename 兜底：只要 zip 内某 css 文件名与 link 的 basename 相同即匹配
    // （忽略路径前缀与大小写）。很多 EPUB 的 <link href> 是相对路径，而 cssResources
    // 的 key 是 zip 内绝对路径，路径解析稍有不慎就会匹配失败、导致整本书籍 CSS 丢失。
    // 用文件名兜底可覆盖"路径解析不一致"的绝大多数情况，确保原书排版（角标/引用/首字下沉等）被保留。
    const linkBase = (href.split('/').pop() || '').toLowerCase();
    if (linkBase) {
      for (const [k, v] of this.cssResources) {
        if (k.toLowerCase().split('/').pop() === linkBase) return v;
      }
    }
    return null;
  }

  /**
   * 查找资源的 base64 数据 URL
   * 尝试多种匹配方式
   */
  private findResourceBase64(src: string, baseHref?: string): string | null {
    if (!src) return null;

    // 如果已经是 data URL 或绝对 URL，直接返回
    if (src.startsWith('data:') || src.startsWith('http') || src.startsWith('blob:')) {
      return src;
    }

    // 构造候选 key：原始、解码 %20、小写、剥离 ../ 前缀后的各种组合，
    // 解决 epub 中“引用路径与 zip 内文件名大小写不一致 / 含 URL 编码空格”导致的匹配失败
    const candidates: string[] = [];
    const add = (s: string) => {
      candidates.push(s);
      try { candidates.push(decodeURIComponent(s)); } catch { /* ignore */ }
      const lower = s.toLowerCase();
      candidates.push(lower);
      try { candidates.push(decodeURIComponent(lower)); } catch { /* ignore */ }
    };
    add(src);
    // 剥离前导 ../ 后的路径
    const stripped = src.replace(/^(\.\.\/)+/, '');
    if (stripped !== src) add(stripped);
    // 文件名
    const srcFile = src.split('/').pop() || '';
    if (srcFile) add(srcFile);
    // 基于章节基准路径解析出的 zip 内“绝对路径”（最可靠的匹配键，解决多层../、OEBPS 目录、反斜杠等问题）
    if (baseHref) {
      const resolved = resolveBookPath(baseHref, src);
      if (resolved) add(resolved);
    }

    // 1) 直接匹配（大小写不敏感地查 Map）
    for (const c of candidates) {
      if (this.resources.has(c)) return this.resources.get(c)!;
    }

    // 2) 包含关系匹配（两边都小写化后比较，避免大小写漏配）
    const srcLower = src.toLowerCase();
    const srcFileLower = (src.split('/').pop() || '').toLowerCase();
    for (const [path, base64] of this.resources) {
      const pl = path.toLowerCase();
      if (pl.includes(srcLower) || srcLower.includes(pl)) return base64;
      const pf = (path.split('/').pop() || '').toLowerCase();
      if (pf && srcFileLower && pf === srcFileLower) return base64;
    }

    // 未找到匹配
    console.warn(`[EPUB] Image not found: ${src} (available: ${Array.from(this.resources.keys()).slice(0, 5).join(', ')}...)`);
    return null;
  }

  /**
   * 替换 CSS url() 中的资源引用为 base64
   */
  private replaceResourceUrls(css: string, baseHref?: string): string {
    return css.replace(/url\(['"]?([^'"\)]+)['"]?\)/g, (match, url) => {
      const base64 = this.findResourceBase64(url, baseHref);
      if (base64) return `url("${base64}")`;
      return match;
    });
  }

  // ============ 内嵌字体处理 ============

  /**
   * 从 CSS 文本中摘出所有 @font-face 块，存入 fontFaceRules（按 family|src 去重），
   * 并从 CSS 中删除（避免 120 章各存一份 MB 级 base64，≈560MB 内存）。
   * 返回去掉 @font-face 后的 CSS。
   */
  private harvestFontFaces(css: string): string {
    const re = /@font-face\s*\{[^}]*\}/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(css))) {
      const block = m[0];
      const key = this.fontFaceKey(block);
      if (!this.fontFaceRules.has(key)) {
        this.fontFaceRules.set(key, block);
        this.fontCssCache = null; // 缓存失效
      }
    }
    return css.replace(re, '');
  }

  private fontFaceKey(block: string): string {
    const fam = (block.match(/font-family\s*:\s*([^;{}]+);/i) || [])[1] || '';
    const src = (block.match(/src\s*:\s*([^;{}]+);/i) || [])[1] || '';
    return (fam + '|' + src).toLowerCase();
  }

  /**
   * 严格匹配字体 @font-face 的 src（与 findResourceBase64 不同，不复用 includes 双向松匹配，
   * 避免把图片资源误当字体）。
   */
  private findFontBase64(src: string, baseHref?: string): string | null {
    if (!src) return null;
    if (src.startsWith('data:') || src.startsWith('http') || src.startsWith('blob:')) return src;

    const candidates: string[] = [];
    const add = (s: string) => {
      if (!s) return;
      candidates.push(s);
      try { candidates.push(decodeURIComponent(s)); } catch { /* ignore */ }
      const lower = s.toLowerCase();
      candidates.push(lower);
      try { candidates.push(decodeURIComponent(lower)); } catch { /* ignore */ }
    };
    add(src);
    const stripped = src.replace(/^(\.\.\/)+/, '');
    if (stripped !== src) add(stripped);
    const file = src.split('/').pop() || '';
    if (file) add(file);
    if (baseHref) {
      const resolved = resolveBookPath(baseHref, src);
      if (resolved) add(resolved);
    }
    for (const c of candidates) {
      if (this.fontResources.has(c)) return this.fontResources.get(c)!;
    }
    return null;
  }

  /**
   * 把书籍 CSS 里 font-family 列表的「最后一项为通用族」替换为语言字体栈（保留前面的具体族名，
   * 如 'PT-Serif'）；没有通用族结尾则在末尾追加语言栈作为兜底。等宽字体保住 code/pre 外观。
   * 跳过含 var() 的声明（避免破坏 --reader-font-family 变量）。
   */
  private withLatinFallback(css: string): string {
    const stack = this.lang === 'ja' ? FONT_STACKS.jaSerif : FONT_STACKS.serif;
    const monoStack = FONT_STACKS.mono;
    return css.replace(/font-family\s*:\s*([^;}{]+);/gi, (match, body: string) => {
      if (/var\(/i.test(body)) return match; // 跳过 CSS 变量
      const families = body.split(',').map(s => s.trim()).filter(Boolean);
      if (families.length === 0) return match;
      const last = families[families.length - 1];
      if (GENERIC_FAMILY_RE.test(last)) {
        if (/monospace/i.test(last)) {
          families[families.length - 1] = monoStack; // 等宽：保住 code/pre
        } else {
          families[families.length - 1] = stack;     // serif/sans-serif/... -> 拉丁栈
        }
        return `font-family: ${families.join(', ')};`;
      }
      // 没有通用族结尾：追加语言栈作为兜底
      return `font-family: ${families.join(', ')}, ${stack};`;
    });
  }

  /**
   * 返回全书共享的 @font-face CSS（url 已内联为 data: URL）。
   * 只保留 src 能解析到字体文件的规则；解析不到的规则丢弃。
   * 缓存失效由 harvestFontFaces 触发（fontCssCache = null）。
   */
  getFontCss(): string {
    if (this.fontCssCache !== null) return this.fontCssCache;
    const parts: string[] = [];
    for (const block of this.fontFaceRules.values()) {
      let hasData = false;
      const replaced = block.replace(/url\(['"]?([^'"\)]+)['"]?\)/g, (mm, url: string) => {
        const data = this.findFontBase64(url);
        if (data) { hasData = true; return `url("${data}")`; }
        return mm;
      });
      if (hasData) parts.push(replaced);
    }
    this.fontCssCache = parts.join('\n');
    return this.fontCssCache;
  }

  // 获取章节纯文本（用于搜索/AI分析，不用于渲染）
  getPlainText(href: string): string {
    const html = this.rawCache.get(href) || '';
    if (!html) return '';
    const temp = document.createElement('div');
    temp.innerHTML = html;
    return (temp.textContent || '').replace(/\s+/g, ' ').trim();
  }

  // 缓存原始 HTML 用于提取纯文本
  private rawCache: Map<string, string> = new Map();

  async getChapterContentWithCache(href: string): Promise<string> {
    const res = await this.getChapterContent(href);
    this.rawCache.set(href, res.html);
    return res.html;
  }

  async getAllContent(): Promise<{ chapters: Chapter[]; contents: Map<string, string> }> {
    // 先提取所有资源
    await this.extractResources();
    
    const chapters = await this.getChapters();
    const contents = new Map<string, string>();
    
    // 递归加载所有章节内容（包括子章节）
    const loadChapter = async (chapter: Chapter) => {
      if (chapter.href) {
        try {
          const content = await this.getChapterContent(chapter.href, chapter.anchor);
          contents.set(chapter.id, content.html);
        } catch (e) {
          console.warn(`Failed to load chapter ${chapter.id}:`, e);
          contents.set(chapter.id, '');
        }
      }
      // 递归加载子章节
      if (chapter.children && chapter.children.length > 0) {
        for (const child of chapter.children) {
          await loadChapter(child);
        }
      }
    };
    
    // 加载所有章节
    for (const chapter of chapters) {
      await loadChapter(chapter);
    }
    
    return { chapters, contents };
  }
}

// ============ PDF 解析器 ============
export class PDFParser {
  private pdf: pdfjs.PDFDocumentProxy | null = null;

  async init(arrayBuffer: ArrayBuffer): Promise<void> {
    // 设置 workerSrc 为 Vite 打包后的路径
    pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
    // 传递 ArrayBuffer 的副本，避免被 worker transfer 后原始 buffer 被分离
    const data = new Uint8Array(arrayBuffer.slice(0));
    try {
      // 4.4.24：提供 pdf.js 可选解码器资源（JPEG2000/JBIG2/ICC 走 wasm，
      // CJK 走 cmaps，非内嵌标准字体走 standardFontData）。路径对应
      // public/pdf-assets/；缺失 wasmUrl 会导致 JPX/JBIG2 图片整页空白。
      this.pdf = await pdfjs.getDocument({
        data,
        cMapUrl: '/pdf-assets/cmaps/',
        standardFontDataUrl: '/pdf-assets/standard_fonts/',
        wasmUrl: '/pdf-assets/wasm/',
      }).promise;
    } catch (e: any) {
      console.error('[PDF] getDocument failed:', e?.message || e);
      throw e;
    }
  }

  getMetadata(): { title: string; author: string } {
    return {
      title: 'PDF Document',
      author: 'Unknown Author'
    };
  }

  getNumPages(): number {
    return this.pdf?.numPages || 0;
  }

  async getPageText(pageNum: number): Promise<{ text: string; items: PDFTextItem[] }> {
    if (!this.pdf) return { text: '', items: [] };
    
    try {
      const page = await this.pdf.getPage(pageNum);
      const textContent = await page.getTextContent();
      
      const items: PDFTextItem[] = [];
      let fullText = '';
      
      const textItems = textContent.items.filter((item: any) => item.str && item.str.trim());
      const lines: Map<number, any[]> = new Map();
      
      textItems.forEach((item: any) => {
        const y = Math.round(item.transform[5] / 5) * 5;
        if (!lines.has(y)) lines.set(y, []);
        lines.get(y)!.push(item);
      });
      
      const sortedY = Array.from(lines.keys()).sort((a, b) => b - a);
      
      sortedY.forEach(y => {
        const lineItems = lines.get(y)!;
        lineItems.sort((a, b) => a.transform[4] - b.transform[4]);
        
        lineItems.forEach((item: any) => {
          items.push({
            text: item.str,
            x: item.transform[4],
            y: item.transform[5],
            width: item.width,
            height: item.height,
            fontName: item.fontName,
            fontSize: item.height
          });
          fullText += item.str;
        });
        fullText += '\n';
      });
      
      return { text: fullText.trim(), items };
    } catch (e) {
      console.error('Error getting page text:', e);
      return { text: '', items: [] };
    }
  }

  async getPageAsImage(pageNum: number, scale: number = 1.5): Promise<string | null> {
    if (!this.pdf) return null;
    
    try {
      const page = await this.pdf.getPage(pageNum);
      const viewport = page.getViewport({ scale });
      
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      
      // @ts-ignore
      await page.render({ canvasContext: ctx, viewport }).promise;
      
      return canvas.toDataURL('image/png');
    } catch (e) {
      console.error('Error rendering page:', e);
      return null;
    }
  }

  async getAllText(): Promise<{ pageNum: number; text: string; items: PDFTextItem[] }[]> {
    if (!this.pdf) return [];
    
    const results = [];
    for (let i = 1; i <= this.pdf.numPages; i++) {
      try {
        const { text, items } = await this.getPageText(i);
        results.push({ pageNum: i, text, items });
      } catch (e) {
        results.push({ pageNum: i, text: '', items: [] });
      }
    }
    return results;
  }

  /** 逐页统计文本量（词/字符数），用于按文本量加权的阅读进度。无文字层的扫描版返回全 0。 */
  async getPageTextCounts(lang: string): Promise<number[]> {
    const pages = this.getNumPages();
    const counts: number[] = [];
    for (let i = 1; i <= pages; i++) {
      try {
        const { text } = await this.getPageText(i);
        counts.push(countTextUnits(text || '', lang));
      } catch {
        counts.push(0);
      }
    }
    return counts;
  }

  /**
   * 4.4.20：dest → 页码的解析器下沉到 pdfDest.ts（可单测的三态逻辑 + 缓存）。
   *
   * 缓存是必须的：1000 条书签就是 1000 次 getPageIndex，pdfjs 每次都要遍历页树，
   * 不缓存会退化成 O(N²)。解析器缓存在实例上，生命周期与 PDFParser 一致——
   * Reader 整个会话都持有 parserRef，所以目录点击的懒解析也能复用同一份缓存。
   */
  private destResolver: ((dest: unknown) => Promise<number | null>) | null = null;

  /** 供目录点击时懒解析 dest 使用（page 为 null 的老条目） */
  getDestPageResolver(): ((dest: unknown) => Promise<number | null>) | null {
    if (!this.pdf) return null;
    if (!this.destResolver) {
      this.destResolver = createDestPageResolver(createPdfDestAdapter(this.pdf));
    }
    return this.destResolver;
  }

  async generateChaptersFromOutline(): Promise<Chapter[]> {
    if (!this.pdf) return [];

    // Try to get PDF outline (bookmarks) first
    let outline: OutlineEntry[] = [];
    try {
      outline = (await this.pdf.getOutline()) || [];
    } catch (e) {
      console.log('[PDF] No outline found');
    }

    // 4.4.19：树→章节的纯逻辑抽到 pdfOutline.ts（可单测，且修复了 id 碰撞）
    // 4.4.20：dest 解析改走 pdfDest.ts，dest[0] 为纯数字时不再抛错
    const resolver = this.getDestPageResolver();
    const chapters = await buildOutlineChapters(
      outline,
      (item) => (resolver ? resolver(item?.dest) : Promise.resolve(null)),
      this.pdf.numPages,
    );
    if (chapters.length > 0) return chapters;

    return this.generateChapters(); // 无 outline：每页一章
  }

  generateChapters(): Chapter[] {
    // Synchronous fallback - used during initial parse
    if (!this.pdf) return [];
    const numPages = this.pdf.numPages;
    const chapters: Chapter[] = [];
    
    for (let i = 0; i < numPages; i++) {
      chapters.push({
        id: `page-${i + 1}`,
        title: `第 ${i + 1} 页`,
        index: i,
        href: String(i + 1),
      });
    }
    
    return chapters;
  }
}

// ============ TXT 解析器 ============
export async function parseTXT(
  file: File,
  title: string,
  author: string,
  language: Language,
  customCover?: string
): Promise<Book> {
  let text: string;
  try {
    text = await readFileAsText(file);
  } catch (e) {
    throw new Error('无法读取文本文件');
  }
  
  if (!text || text.trim().length === 0) {
    throw new Error('文本文件为空');
  }
  
  const words = text.split(/\s+/).filter(w => w.length > 0).length;
  const finalTitle = title || file.name.replace(/\.txt$/i, '') || 'Text Document';
  const finalAuthor = author || 'Unknown Author';
  const cover = customCover || generateDefaultCover(finalTitle);
  
  const paragraphs = text.split(/\n\s*\n/).filter(p => p.trim().length > 0);
  const paragraphsPerChapter = 30;
  const chapters: Chapter[] = [];
  
  for (let i = 0; i < paragraphs.length; i += paragraphsPerChapter) {
    const chapterNum = Math.floor(i / paragraphsPerChapter) + 1;
    const _chapterParagraphs = paragraphs.slice(i, i + paragraphsPerChapter);
    void _chapterParagraphs;
    chapters.push({
      id: `chapter-${chapterNum}`,
      title: `第 ${chapterNum} 章`,
      index: chapterNum - 1,
    });
  }
  
  if (chapters.length === 0) {
    chapters.push({ id: 'chapter-1', title: '全文', index: 0 });
  }
  
  const textBytes = new TextEncoder().encode(text);

  return {
    id: generateId(),
    title: finalTitle,
    author: finalAuthor,
    cover,
    language,
    format: 'txt',
    fileData: new Blob([textBytes.buffer], { type: 'text/plain' }),
    fileType: 'text/plain',
    createdAt: Date.now(),
    chapters,
    totalWords: words,
    currentChapter: 0
  };
}

// ============ 主解析函数 ============
export async function parseBook(
  file: File,
  metadata: {
    title: string;
    author: string;
    language: Language;
    cover?: string;
  }
): Promise<Book> {
  const fileName = file.name.toLowerCase();
  if (file.size > MAX_BOOK_SIZE) {
    throw new Error(`文件过大，请上传小于 ${MAX_BOOK_SIZE_MB}MB 的文件`);
  }
  
  try {
    if (fileName.endsWith('.epub')) {
      return await parseEPUB(file, metadata.title, metadata.author, metadata.language, metadata.cover);
    } else if (fileName.endsWith('.pdf')) {
      return await parsePDF(file, metadata.title, metadata.author, metadata.language, metadata.cover);
    } else if (fileName.endsWith('.txt')) {
      return await parseTXT(file, metadata.title, metadata.author, metadata.language, metadata.cover);
    } else {
      throw new Error('不支持的文件格式，请使用 EPUB、PDF 或 TXT 文件');
    }
  } catch (e: any) {
    console.error('Parse book error:', e);
    throw e;
  }
}

// ============ EPUB 解析（主函数） ============
async function parseEPUB(
  file: File,
  title: string,
  author: string,
  language: Language,
  customCover?: string
): Promise<Book> {
  let arrayBuffer: ArrayBuffer;
  
  try {
    arrayBuffer = await readFileAsArrayBuffer(file);
  } catch (e) {
    throw new Error('无法读取 EPUB 文件');
  }
  
  let parser: EPUBParser;
  try {
    parser = new EPUBParser(arrayBuffer);
    await parser.init();
  } catch (e) {
    console.error('Failed to parse EPUB:', e);
    throw new Error('无法解析 EPUB 文件，文件可能已损坏');
  }
  
  // 先提取所有图片资源
  await parser.extractResources();
  
  const meta = parser.getMetadata();
  const finalTitle = title || meta.title || 'Unknown Book';
  const finalAuthor = author || meta.author || 'Unknown Author';
  
  // 获取封面
  let cover: string;
  if (customCover) {
    cover = customCover;
  } else {
    const coverUrl = await parser.getCoverUrl();
    cover = coverUrl || generateDefaultCover(finalTitle);
  }
  
  // 获取章节（已过滤非正文）
  let chapters: Chapter[];
  try {
    chapters = await parser.getChapters();
  } catch (e) {
    chapters = [];
  }
  
  return {
    id: generateId(),
    title: finalTitle,
    author: finalAuthor,
    cover,
    language,
    format: 'epub',
    fileData: new Blob([arrayBuffer], { type: 'application/epub+zip' }),
    fileType: 'application/epub+zip',
    createdAt: Date.now(),
    chapters: chapters.length > 0 ? chapters : undefined,
    currentChapter: 0
  };
}

// ============ PDF 解析（主函数） ============
async function parsePDF(
  file: File,
  title: string,
  author: string,
  language: Language,
  customCover?: string
): Promise<Book> {
  let arrayBuffer: ArrayBuffer;
  
  try {
    arrayBuffer = await readFileAsArrayBuffer(file);
  } catch (e) {
    throw new Error('无法读取 PDF 文件');
  }
  
  // 立即复制一份独立的 buffer 用于保存到数据库
  //（pdfjs.init() 会消耗/transfer 传进去的 ArrayBuffer）
  const saveBuffer = arrayBuffer.slice(0);
  
  let parser = new PDFParser();
  try {
    await parser.init(arrayBuffer);
  } catch (e: any) {
    console.error('[PDF] init error:', e);
    const detail = e?.message || String(e);
    throw new Error(`PDF 解析失败: ${detail}`);
  }
  
  const finalTitle = title || file.name.replace(/\.pdf$/i, '') || 'PDF Document';
  
  let cover: string;
  if (customCover) {
    cover = customCover;
  } else {
    const coverImage = await parser.getPageAsImage(1, 0.5);
    cover = coverImage || generateDefaultCover(finalTitle);
  }
  
  // Try to get chapters from PDF outline (bookmarks), fallback to per-page
  let chapters: Chapter[];
  try {
    chapters = await parser.generateChaptersFromOutline();
  } catch (e) {
    chapters = parser.generateChapters();
  }
  // 使用独立的 saveBuffer，不受 pdfjs 影响
  return {
    id: generateId(),
    title: finalTitle,
    author: author || 'Unknown Author',
    cover,
    language,
    format: 'pdf',
    fileData: new Blob([saveBuffer], { type: 'application/pdf' }),
    fileType: 'application/pdf',
    createdAt: Date.now(),
    chapters,
    currentChapter: 0,
    totalWords: parser.getNumPages() * 250
  };
}

// ============ 获取书籍内容（阅读器用） ============
export async function getBookContent(
  book: Book
): Promise<{ parser: EPUBParser | PDFParser | null; chapters: Chapter[]; contents: Map<string, string>; cssContents: Map<string, string>; fontCss: string }> {
  const contents = new Map<string, string>();
  const cssContents = new Map<string, string>();
  
  try {
    const arrayBuffer = await fileDataToArrayBuffer(book.fileData);
    
    if (book.format === 'epub') {
      let parser: EPUBParser;
      try {
        parser = new EPUBParser(arrayBuffer);
        await parser.init();
        parser.setLanguage(book.language);
      } catch (e) {
        return { parser: null, chapters: book.chapters || [], contents, cssContents, fontCss: '' };
      }
      
      // 提取图片资源
      await parser.extractResources();
      
      let chapters: Chapter[];
      try {
        chapters = await parser.getChapters();
      } catch (e) {
        chapters = book.chapters || [];
      }
      
      // 章节极多时（按 spine 补全后可能从几十涨到几百）不再一次性预加载全部正文，
      // 否则打开书籍会长时间无响应。超出的章节由 Reader 在切换/初始化时按需加载。
      const PRELOAD_LIMIT = 120;
      let preloaded = 0;

      // 递归加载章节内容（包括子章节）
      const loadChapterRecursively = async (chapter: Chapter) => {
        if (chapter.href) {
          if (preloaded >= PRELOAD_LIMIT) return;
          try {
            const content = await parser.getChapterContent(chapter.href, chapter.anchor);
            contents.set(chapter.id, content.html);
            // 同步保存书籍 CSS，供初始章节渲染时注入（之前只存 html 导致初始章节完全没书籍样式）
            if (content.css) cssContents.set(chapter.id, content.css);
            preloaded++;
          } catch (e) {
            contents.set(chapter.id, '');
          }
        }
        if (chapter.children && chapter.children.length > 0) {
          for (const child of chapter.children) {
            await loadChapterRecursively(child);
          }
        }
      };

      if (chapters.length > 0) {
        for (const chapter of chapters) {
          await loadChapterRecursively(chapter);
          if (preloaded >= PRELOAD_LIMIT) break;
        }
      }

      if (preloaded >= PRELOAD_LIMIT) {
        console.log(`[EPUB] 章节数过多，仅预加载前 ${preloaded} 章，其余按需加载`);
      }

      return { parser, chapters, contents, cssContents, fontCss: parser.getFontCss() };
      
    } else if (book.format === 'pdf') {
      let parser = new PDFParser();
      try {
        await parser.init(arrayBuffer);
      } catch (e) {
        return { parser: null, chapters: book.chapters || [], contents, cssContents, fontCss: '' };
      }
      
      // 4.4.19：**每次开书都重新解析** PDF 目录，不再复用库里的旧数据。
      // 原因：旧目录是用「PDF 对象号」当页码写进去的（几乎必然错），且 id 有碰撞，
      // 只靠「为空才重建」永远修不好存量书。getOutline() 很轻，重解析是自愈的最低成本。
      // 上层（Reader）会把新目录与库里的做 diff 后回写。
      let chapters: Chapter[];
      try {
        chapters = await parser.generateChaptersFromOutline();
      } catch (e) {
        chapters = parser.generateChapters();
      }
      if (chapters.length === 0) chapters = book.chapters || [];
      
      // PDF content is rendered on-demand by PDFCanvasViewer — no need to preload
      return { parser, chapters, contents, cssContents, fontCss: '' };
      
    } else if (book.format === 'txt') {
      let text: string;
      try {
        text = await fileDataToText(book.fileData);
      } catch (e) {
        return { parser: null, chapters: book.chapters || [], contents, cssContents, fontCss: '' };
      }
      
      const chapters = book.chapters || [];
      
      if (chapters.length > 0) {
        const paragraphs = text.split(/\n\s*\n/).filter(p => p.trim().length > 0);
        // 使用与 parseTXT 相同的固定分段逻辑（每章 30 段），确保章节边界一致
        const paragraphsPerChapter = 30;

        chapters.forEach((chapter, index) => {
          const startIdx = index * paragraphsPerChapter;
          const endIdx = Math.min((index + 1) * paragraphsPerChapter, paragraphs.length);
          contents.set(chapter.id, paragraphs.slice(startIdx, endIdx).join('\n\n'));
        });
      } else {
        contents.set('chapter-1', text);
      }
      
      return { parser: null, chapters, contents, cssContents, fontCss: '' };
    }
  } catch (e) {
    console.error('Error getting book content:', e);
  }
  
  return { parser: null, chapters: book.chapters || [], contents, cssContents, fontCss: '' };
}

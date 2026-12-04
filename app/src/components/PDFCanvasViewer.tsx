import { useEffect, useLayoutEffect, useRef, useState, useCallback, memo } from 'react';
import * as pdfjs from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { HighlightDB } from '@/lib/db';
import { fileDataToArrayBuffer } from '@/lib/fileParser';
import { createDestPageResolver, createPdfDestAdapter } from '@/lib/pdfDest';
import { extractContextWithNeighbors } from '@/lib/contextExtract';
import { ZoomIn, ZoomOut, Maximize, ChevronLeft, ChevronRight } from 'lucide-react';
import type { WordMarker } from '@/types';

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

// pdf.js v5 主入口导出 TextLayer，但类型声明可能缺失，故用 any 取用。
// TextLayer 渲染一个透明 DOM 文字层（与 Canvas 文字像素对齐），用于 CSS Custom Highlight API 精确染色。
const TextLayerCtor = (pdfjs as any).TextLayer;

interface WordBox {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  sentence: string;
  // 映射桥：本 WordBox 由 buildBoxes 从 textContent items 切出，itemIdx 指向其在
  // "含 str 的 textContent item" 中的下标（含空串也计槽位），与 pdf.js TextLayer 的
  // textDivs 数组下标严格对齐。rawStart/rawEnd 是该词在 item 原始 str 中的字符偏移，
  // 用于通过 CSS Custom Highlight API 精确染色（零 side-bearing 缝隙）。
  itemIdx: number;
  rawStart: number;
  rawEnd: number;
  // 断词续接标志：本 text item 以行末断词连字符结尾（如 "doc-" / "reason-"），
  // 词在下一行续接。仅用于 compoundNorm / 选中文本续接判断，绝不进入 word.text，
  // 否则高亮文本会带上断词连字符（如 "doctrines-"）且视觉框会盖到行末连字符字形。
  joinsNext?: boolean;
  // 语境重建用：本词与上一词之间、同一 text item 内的原始片段（含空格、标点、
  // 以及 ∈ ∀ ∑ ∫ ≤ ≥ ≠ → ∞ 等数学符号）。WordBox.text 因词切分正则排除了
  // \p{P}\p{S}，符号只剩在这些片段里，故语境文本必须用 pre/post 还原，
  // 否则数学书语境会支离破碎。post 仅 item 内最后一个词持有。
  pre?: string;
  post?: string;
}

interface HlEntry {
  range: [number, number];
  type?: 'underline' | 'highlight';
}

interface LinkAnnotation {
  rect: [number, number, number, number];
  dest: string | any[] | null;
  url?: string;
  action?: any;
}

interface PDFCanvasViewerProps {
  fileData: string | Blob;
  pageNum: number;
  bookId?: string;
  chapterIndex?: number;
  onTextSelect?: (text: string, sentence?: string, range?: [number, number]) => void;
  onPageCount?: (count: number) => void;
  onPageChange?: (page: number) => void;
  highlightVersion?: number;
  wordMarkers?: WordMarker[];
  // 保留以兼容父组件调用；本组件现已通过"提交后安全网"自行重绘，不再依赖此 prop 触发。
  showSidebar?: boolean;
}

const MIN_SCALE = 0.3;
const MAX_SCALE = 4.0;

// 连字符字符集（含 ASCII 连字符与常见 Unicode 连字符/破折号）。用于换行断词续接判断，
// 避免 "well-" + "known" 因字符集不全而无法接成 "well-known"。
// 注意：U+00AD 软连字符已被 clean() 删除，无需列入；U+2011 非断 hyphen 落在 2010-2015 区间内。
const HYPHEN_RE = /[-֊‐-―⸗⸚゠﹘﹣－]/;

function clean(str: string): string {
  return str.replace(/[\u00AD\u200B-\u200F\u2060\uFEFF]/g, '');
}

/**
 * 归一化用于"标记命中"比较：转小写并去掉所有标点/符号（含连字符、撇号、破折号等）。
 * 这样已标记词 "well-known" 能与 PDF 中因换行断词拆出的 "well-" / "known" 命中同一标记。
 */
function normMatch(str: string): string {
  return str.toLowerCase().replace(/[\p{P}\p{S}]/gu, '');
}

/**
 * 检测两个单词是否在同一视觉行上。
 * 使用中点垂直距离判断，允许因字体差异（如上下标）带来的微小偏移。
 * 阈值取两个单词平均高度的 45%，兼容同行的字号变化。
 */
function isSameLine(a: WordBox, b: WordBox): boolean {
  const midA = a.y + a.h / 2;
  const midB = b.y + b.h / 2;
  return Math.abs(midA - midB) < (a.h + b.h) / 2 * 0.45;
}

/**
 * 动态溢出补偿：pdf.js 文本坐标与实际渲染字体存在系统偏差。
 * pdf.js 返回的是字体度量边界(em box)，而 Canvas 渲染的实际字形(glyph)往往超出这个范围，
 * 差异量与字号成正比。此函数返回按字号等比缩放的 padding。
 *
 * 关键观察（来自用户截图）：
 *   - 高度方向偏差大：字形顶部/底部常超出 em box，需较大补偿
 *   - 宽度方向偏差小：字形的左右边界通常在 em box 内，过多补偿会溢出到相邻词
 */
function wordOverflow(h: number): { padLeft: number; padTop: number; padW: number; padH: number } {
  const base = Math.max(6, h);
  return {
    // 左右按比例补偿字形"侧边空白"(side bearing)：墨迹常略微超出 pdf.js 的排版占位宽度，
    // 左/右各补 ~0.14~0.16 字号，避免 "部分单词在高亮之外"。值偏小以防溢出到相邻词。
    padLeft: Math.max(2, Math.round(base * 0.14)),   // 左溢出 ~2-3px (盖住左 side bearing，如 J/T/引号)
    padTop:  Math.max(4, Math.round(base * 0.55)),   // 上溢出 ~4-8px (盖住 ascender)
    padW:    Math.max(6, Math.round(base * 0.30)),   // 宽度增量 ~6-9px（其中右溢出≈padW-padLeft，盖住末字右 side bearing）
    padH:    Math.max(9, Math.round(base * 0.90)),   // 高度增量 ~9-13px (盖住 descender)
  };
}

const PDFCanvasViewer = memo(function PDFCanvasViewerInternal({
  fileData,
  pageNum,
  bookId,
  chapterIndex = 0,
  onTextSelect,
  onPageCount,
  onPageChange,
  highlightVersion = 0,
  wordMarkers = [],
  showSidebar = false,
}: PDFCanvasViewerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pdfRef = useRef<pdfjs.PDFDocumentProxy | null>(null);
  /** 4.4.20：dest → 页码解析器（含缓存），文档加载完成后绑定 */
  const destResolverRef = useRef<((dest: unknown) => Promise<number | null>) | null>(null);
  const wordsRef = useRef<WordBox[]>([]);
  const containerRef = useRef<HTMLDivElement>(null);
  const outerRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startIdx: number; active: boolean }>({ startIdx: -1, active: false });
  const selRangeRef = useRef<[number, number] | null>(null);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [totalPages, setTotalPages] = useState(0);
  const [scale, setScale] = useState(1.5);
  // Force re-render for overlays (lightweight integer)
  const [, setTick] = useState(0);

  // hlEntries ref — never triggers React re-render, overlays drawn via DOM directly
  const hlEntriesRef = useRef<HlEntry[]>([]);
  const markedSetRef = useRef<Set<string>>(new Set());
  const linkAnnotationsRef = useRef<LinkAnnotation[]>([]);
  const viewportRef = useRef<pdfjs.PageViewport | null>(null);

  // Track whether a highlight reload was requested while words were not ready
  const pendingHighlightReloadRef = useRef(false);
  // Render generation counter to prevent stale async results from overwriting state
  const renderGenerationRef = useRef(0);
  // 跟踪当前正在进行的 page.render() 任务，翻页/缩放时用于取消并等待释放 canvas，
  // 避免 "Cannot use the same canvas during multiple render() operations"。
  const renderTaskRef = useRef<any>(null);

  // Sync marked words from props into ref, 并立即重绘。
  // ⚠️ 关键修复：drawAllOverlays 读的是 markedSetRef.current，而它只在 effect 里更新。
  // 此前 markedSetRef 在被动 useEffect 里更新，而重绘发生在更早的 useLayoutEffect（依赖
  // wordMarkers），于是立即重绘用的是旧集合 → 新加的生词标记要等翻页/重进出才显示。
  // 现改为：更新 ref 后立刻在同一处重绘；并把 wordMarkers 从下方重绘 layout effect 的
  // 依赖里摘掉，避免它用「ref 还是旧的」那一刻抢先画一版把新标记盖掉。
  // 注意：用 normMatch 归一化（去标点/连字符），使 "well-known" 能与 PDF 中断行拆出的词命中。
  useEffect(() => {
    markedSetRef.current = new Set((wordMarkers || []).map(w => normMatch(w.word)));
    if (wordsRef.current.length > 0 && overlayContainerRef.current) {
      overlayContainerRef.current.innerHTML = '';
      drawAllOverlays();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wordMarkers]);

  /**
   * 读取本页高亮并解析为词索引区间（供覆盖层绘制）。
   * 渲染流程与 highlightVersion 变化两条路径共用，避免两处逻辑漂移。
   */
  const loadHighlightEntries = useCallback(async (words: WordBox[]): Promise<HlEntry[]> => {
    if (!bookId || !words || words.length === 0) return [];
    try {
      const all = await HighlightDB.getByBookId(bookId);
      const pageHls = all.filter(h => h.chapterIndex === chapterIndex);
      const entries: HlEntry[] = [];
      for (const h of pageHls) {
        if (!h.text && h.startIndex == null) continue;
        const r = resolveHighlightRange(words, h);
        if (r) entries.push({ range: r, type: (h.type as 'underline' | 'highlight') || 'highlight' });
      }
      return entries;
    } catch {
      return [];
    }
  }, [bookId, chapterIndex]);

  // Load saved highlights from DB into ref
  useEffect(() => {
    if (!bookId) { hlEntriesRef.current = []; return; }
    let cancelled = false;

    (async () => {
      let words = wordsRef.current;
      if (!words || words.length === 0) {
        await new Promise(r => setTimeout(r, 120));
        if (cancelled) return;
        words = wordsRef.current;
        if (!words || words.length === 0) {
          // 词框尚未就绪（首次渲染较慢）：打标记，等渲染流程完成后再补一次加载
          pendingHighlightReloadRef.current = true;
          return;
        }
      }

      try {
        const entries = await loadHighlightEntries(words);
        if (cancelled) return;
        hlEntriesRef.current = entries;
        pendingHighlightReloadRef.current = false;
        // ⚠️ 必须在此主动重绘：[highlightVersion] 的 layout effect 早于本异步加载完成
        // （layout 先于 passive 执行），不补这一下，新建的高亮/下划线要等翻页或缩放才画出来。
        if (wordsRef.current.length > 0 && overlayContainerRef.current) {
          overlayContainerRef.current.innerHTML = '';
          drawAllOverlays();
        }
      } catch {
        /* ignore */
      }
    })();

    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId, chapterIndex, highlightVersion]);

  // ===== Load PDF =====
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    pdfRef.current = null;
    wordsRef.current = [];
    hlEntriesRef.current = [];
    selRangeRef.current = null;
    if (overlayContainerRef.current) overlayContainerRef.current.innerHTML = '';
    if (textLayerContainerRef.current) textLayerContainerRef.current.textContent = '';
    textSpansRef.current = [];

    (async () => {
      try {
        const bytes = new Uint8Array(await fileDataToArrayBuffer(fileData));
        // 4.4.24：提供 pdf.js 可选解码器资源。JPEG2000(JPX)/JBIG2 图片与 ICC
        // 色彩管理走 wasm 解码器；CJK 文本走 cmaps；非内嵌标准字体走
        // standardFontData。不设置 wasmUrl 时 pdf.js 会静默跳过 JPX/JBIG2 图片
        // → 整页空白（Edge/PDFium 能解故正常）。路径对应 public/pdf-assets/。
        const pdfjsAssetBase = '/pdf-assets/';
        const docInit = {
          data: bytes,
          cMapUrl: pdfjsAssetBase + 'cmaps/',
          standardFontDataUrl: pdfjsAssetBase + 'standard_fonts/',
          wasmUrl: pdfjsAssetBase + 'wasm/',
        };
        let pdf: pdfjs.PDFDocumentProxy | undefined;
        try {
          pdf = await pdfjs.getDocument(docInit).promise;
        } catch (firstErr: any) {
          // 部分环境（如 Tauri 生产包）worker 加载/执行异常会导致加载失败，
          // 回退到禁用 worker 的主线程渲染模式
          pdfjs.GlobalWorkerOptions.workerSrc = '';
          pdf = await pdfjs.getDocument(docInit).promise;
        }
        if (cancelled) { pdf.destroy(); return; }
        pdfRef.current = pdf;
        // 4.4.20：链接跳转与目录共用同一套 dest 解析（含 dest[0] 为纯数字的分支）
        destResolverRef.current = createDestPageResolver(createPdfDestAdapter(pdf));
        setTotalPages(pdf.numPages);
        try { onPageCount?.(pdf.numPages); } catch (e) { /* ignore */ }
        setLoading(false);
      } catch (e: any) {
        if (!cancelled) { setError(e?.message || 'PDF 加载失败'); setLoading(false); }
      }
    })();
    return () => {
      cancelled = true;
      // 销毁 PDF 文档对象，释放 worker 和内存
      if (pdfRef.current) {
        pdfRef.current.destroy();
        pdfRef.current = null;
      }
      destResolverRef.current = null;
    };
  }, [fileData, onPageCount]);

  // ===== Render page =====
  useEffect(() => {
    if (!pdfRef.current || pageNum < 1 || totalPages < 1) return;
    const generation = ++renderGenerationRef.current;
    let cancelled = false;
    let localTask: any = null;
    wordsRef.current = [];
    hlEntriesRef.current = [];
    selRangeRef.current = null;
    // 清屏与重绘之间没有异步空隙；再加上提交后 useLayoutEffect 安全网，
    // 用户永远不会看到空白覆盖层。
    setRenderError(null);

    (async () => {
      try {
        const page = await pdfRef.current!.getPage(Math.min(pageNum, totalPages));
        if (cancelled || generation !== renderGenerationRef.current) return;
        const viewport = page.getViewport({ scale });
        const dpr = window.devicePixelRatio || 1;
        const cssW = Math.floor(viewport.width);
        const cssH = Math.floor(viewport.height);
        const canvas = canvasRef.current;
        if (!canvas) return;

        // 取消上一个仍在进行中的渲染任务并等待其真正释放 canvas，否则新的
        // page.render() 会抛 "Cannot use the same canvas during multiple
        // render() operations"（快速翻页 / JPX 图片解码较慢时尤易触发）。
        if (renderTaskRef.current) {
          const prev = renderTaskRef.current;
          renderTaskRef.current = null;
          try { prev.cancel(); } catch { /* ignore */ }
          try { await prev.promise; } catch { /* 取消会抛 RenderingCancelledException，忽略 */ }
        }

        canvas.width = Math.floor(cssW * dpr);
        canvas.height = Math.floor(cssH * dpr);
        canvas.style.width = `${cssW}px`;
        canvas.style.height = `${cssH}px`;

        const ctx = canvas.getContext('2d')!;
        ctx.save();
        ctx.scale(dpr, dpr);
        const renderTask = page.render({ canvasContext: ctx, viewport });
        localTask = renderTask;
        renderTaskRef.current = renderTask;
        try {
          await renderTask.promise;
        } catch (e: any) {
          if (e?.name === 'RenderingCancelledException') { ctx.restore(); return; }
          throw e;
        }
        if (renderTaskRef.current === renderTask) renderTaskRef.current = null;
        localTask = null;
        ctx.restore();
        viewportRef.current = viewport;

        if (cancelled || generation !== renderGenerationRef.current) return;

        // 加载链接注释（内部跳转、外部 URL）
        try {
          const annotations = await page.getAnnotations();
          if (cancelled || generation !== renderGenerationRef.current) return;
          linkAnnotationsRef.current = annotations
            .filter((a: any) => a.subtype === 'Link')
            .map((a: any) => ({
              rect: a.rect as [number, number, number, number],
              dest: a.dest || null,
              url: a.url,
              action: a.action,
            }));
        } catch (e) {
          linkAnnotationsRef.current = [];
        }

        if (cancelled || generation !== renderGenerationRef.current) return;

        try {
          const tc = await page.getTextContent();
          if (cancelled || generation !== renderGenerationRef.current) return;
          const items = tc?.items || [];
          const builtWords = buildBoxes(items, viewport);

          // 渲染真实文字层（pdf.js TextLayer）——透明 DOM 文字，仅作 CSS Custom Highlight API 的染色载体，
          // 文字由底层 Canvas 显示，从根本上达到"高亮紧贴字形、零 side-bearing 缝隙"（Koodo 效果）。
          try {
            if (textLayerContainerRef.current) {
              textLayerContainerRef.current.textContent = '';
              // 设置 pdf.js TextLayer 需要的 CSS 缩放变量；缺少它时 font-size/width/height
              // 的 calc() 会失效，导致文字层 span 错位或缩成 0，高亮就会飘到奇怪位置。
              textLayerContainerRef.current.style.setProperty('--scale-factor', String(scale));
              const tl = new TextLayerCtor({ textContentSource: tc, container: textLayerContainerRef.current, viewport });
              textLayerRef.current = tl;
              await tl.render();
              if (cancelled || generation !== renderGenerationRef.current) return;
              textSpansRef.current = (tl.textDivs || []) as HTMLElement[];
            }
          } catch (e) {
            textSpansRef.current = [];
          }
          // Re-match highlights with new words
          // （若之前因词框未就绪而挂起过加载，这里统一补上）
          const entries: HlEntry[] = await loadHighlightEntries(builtWords);
          if (cancelled || generation !== renderGenerationRef.current) return;
          if (cancelled || generation !== renderGenerationRef.current) return;
          wordsRef.current = builtWords;
          hlEntriesRef.current = entries;
          pendingHighlightReloadRef.current = false;
        } catch (e) {
          if (!cancelled && generation === renderGenerationRef.current) wordsRef.current = [];
        }

        if (!cancelled && generation === renderGenerationRef.current) {
          selRangeRef.current = null;
          // 在即将重绘的前一刻才清零覆盖层——与 drawAllOverlays 之间无异步间隙，
          // 彻底消除"闪白消失一阵子"的问题。
          if (overlayContainerRef.current) overlayContainerRef.current.innerHTML = '';
          drawAllOverlays();
        }
      } catch (e: any) {
        if (e?.name === 'RenderingCancelledException') return; // 主动取消，非错误
        console.error('[PDF] render error:', e);
        if (!cancelled && generation === renderGenerationRef.current) {
          setRenderError(e?.message || 'PDF 页面渲染失败');
        }
      }
    })();
    return () => {
      cancelled = true;
      if (localTask) {
        try { localTask.cancel(); } catch { /* ignore */ }
        localTask = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageNum, scale, totalPages]);

  // 当渲染/视图参数变化导致 words 重新计算时，强制重绘覆盖层。
  // 仅在 pageNum/scale/totalPages 变化时触发，不依赖父组件重渲染。
  useLayoutEffect(() => {
    if (wordsRef.current.length > 0) {
      // 清掉旧覆盖层并重绘（绕开任何 key 缓存）
      if (overlayContainerRef.current) overlayContainerRef.current.innerHTML = '';
      drawAllOverlays();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageNum, scale]);

  // 高亮/标记数据变化时重绘（不依赖父组件 setState）。
  // 仅依赖 highlightVersion：生词标记的重绘已由上面的 wordMarkers effect 负责，
  // 此处若再带 wordMarkers，会抢在 markedSetRef 更新前用旧集合画一版，把新标记盖掉。
  useLayoutEffect(() => {
    if (wordsRef.current.length === 0) return;
    drawAllOverlays();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlightVersion]);

  // 覆盖层容器：挂在 canvas 外层 containerRef 上（见 JSX return 中的 <div ref={overlayContainerRef}>），
  // 这样 absolute inset-0 的原点与词坐标（相对 canvas 左上角）严格对齐，高亮不会整体错位。
  // 该 div 在 JSX 中没有任何子节点，React 在 re-render 时不会触碰它的 innerHTML，
  // 所有绘制都通过 drawAllOverlays() 命令式完成——单一代码路径，无竞态、无"闪白"。
  const overlayContainerRef = useRef<HTMLDivElement>(null);

  // 真实文字层容器（pdf.js TextLayer 写入 span）。pointer-events:none、color:transparent，
  // 仅作为 CSS Custom Highlight API 的染色载体，文字由底层 Canvas 显示，避免重影。
  const textLayerContainerRef = useRef<HTMLDivElement>(null);
  const textLayerRef = useRef<any>(null);
  const textSpansRef = useRef<HTMLElement[]>([]);

  /**
   * 把 WordBox 映射为 CSS Custom Highlight API 用的字符级 Range。
   * 通过 buildBoxes 记录的 itemIdx（对齐 TextLayer.textDivs）定位 span，
   * 再用 rawStart/rawEnd（基于 item 原始 str，与 span.textContent 一致）截取精确字符范围。
   * 渲染层文字透明由 Canvas 显示，故高亮背景紧贴字形、零 side-bearing 缝隙（Koodo 效果）。
   */
  const wordIndexToRange = useCallback((wb: WordBox): Range | null => {
    const spans = textSpansRef.current;
    if (!spans || wb.itemIdx < 0 || wb.itemIdx >= spans.length) return null;
    const span = spans[wb.itemIdx];
    if (!span) return null;
    const first = span.firstChild;
    if (!first || first.nodeType !== 3) return null; // 期望首个子节点是文本节点
    const tn = first as Text;
    const len = tn.length;
    let s = wb.rawStart;
    let e = wb.rawEnd;
    if (s < 0 || e > len || s >= e) {
      // 容错：若 TextLayer 文本与 rawStr 不一致导致越界，尝试在文本节点中定位清洗后的词
      const idx = tn.data.indexOf(wb.text);
      if (idx >= 0) { s = idx; e = idx + wb.text.length; }
      else return null;
    }
    try {
      const r = new Range();
      r.setStart(tn, s);
      r.setEnd(tn, e);
      return r;
    } catch {
      return null;
    }
  }, []);

  const drawAllOverlays = useCallback(() => {
    const container = overlayContainerRef.current;
    if (!container) return;
    const words = wordsRef.current;
    if (!words || words.length === 0) return;
    const marked = markedSetRef.current;
    const hlEntries = hlEntriesRef.current;

    // 连字符续词归一化键：若词以连字符结尾，把后续词拼接，使 "well-" / "known" 整链命中 "well-known"
    const compoundNorm: string[] = new Array(words.length);
    for (let i = 0; i < words.length; i++) {
      let j = i;
      let txt = words[i].text;
      while (j + 1 < words.length && words[j].joinsNext) {
        j++;
        txt += words[j].text;
      }
      compoundNorm[i] = normMatch(txt);
    }

    // 生词标记索引（只跳过已被 DB「底色高亮」覆盖的词）。
    // ⚠️ 下划线(underline)不进 covered：它只画 2px 细线、不产生底色，
    // 若把它计入会把同一批词上的生词标记底色一起吞掉，表现为「标记了却不显示高亮」。
    const covered = new Set<number>();
    for (const entry of hlEntries) {
      if (entry.type === 'underline') continue;
      for (let i = entry.range[0]; i <= entry.range[1] && i < words.length; i++) covered.add(i);
    }
    const markedIndices: number[] = [];
    for (let i = 0; i < words.length; i++) {
      if (covered.has(i)) continue;
      if (marked.has(compoundNorm[i])) {
        let j = i;
        while (j + 1 < words.length && words[j].joinsNext) j++;
        for (let k = i; k <= j; k++) if (!covered.has(k)) markedIndices.push(k);
      }
    }

    // 把 WordBox 索引区间转为字符级 Range（供 CSS Custom Highlight API 精确染色）
    const rangesForRange = (s: number, e: number): Range[] => {
      const out: Range[] = [];
      for (let i = s; i <= e && i < words.length; i++) {
        const r = wordIndexToRange(words[i]);
        if (r) out.push(r);
      }
      return out;
    };
    // 链接点击区域（两种模式都需写入 overlay 容器，pointer-events:auto）
    const viewport = viewportRef.current;
    const links = linkAnnotationsRef.current;
    const linkParts: string[] = [];
    if (viewport && links && links.length > 0) {
      for (let i = 0; i < links.length; i++) {
        const link = links[i];
        const [x1, y1, x2, y2] = link.rect;
        const pt1 = viewport.convertToViewportPoint(x1, y1);
        const pt2 = viewport.convertToViewportPoint(x2, y2);
        const left = Math.min(pt1[0], pt2[0]);
        const top = Math.min(pt1[1], pt2[1]);
        const width = Math.max(2, Math.abs(pt2[0] - pt1[0]));
        const height = Math.max(2, Math.abs(pt2[1] - pt1[1]));
        linkParts.push(`<div class="pdf-link-area" data-link-idx="${i}" style="position:absolute;left:${left}px;top:${top}px;width:${width}px;height:${height}px;z-index:10;cursor:pointer;pointer-events:auto;background:rgba(0,0,0,0);border-radius:2px;"></div>`);
      }
    }

    const CSSany = (window as any).CSS;
    const supportsHighlight = !!CSSany && !!CSSany.highlights;
    // 仅当 TextLayer 真正渲染出 span（textSpansRef 非空）时才走 Highlight 路径；
    // 否则（TextLayer 未渲染/异常）退回坐标矩形兜底，确保高亮绝不会"整体消失"。
    const useHighlight = supportsHighlight && textSpansRef.current.length > 0;
    if (typeof window !== 'undefined' && (window as any).__pdfDebug !== false) {
      console.log('[PDF overlay] words=%d spans=%d CSS.highlights=%s useHighlight=%s', words.length, textSpansRef.current.length, supportsHighlight, useHighlight);
    }
    if (useHighlight) {
      // 先清旧高亮，杜绝翻页/缩放残留
      CSSany.highlights.delete('pdf-hl');
      CSSany.highlights.delete('pdf-ul');
      CSSany.highlights.delete('pdf-mark');
      CSSany.highlights.delete('pdf-sel');
    }

    // 覆盖层内容 + 同行合并工具（Highlight API 路线与 Fallback 路线共用）
    const parts: string[] = [];
    function pushMergedSegments(
      indices: number[],
      render: (first: WordBox, last: WordBox) => string,
    ) {
      if (indices.length === 0) return;
      let groupStart = 0;
      for (let i = 0; i < indices.length; i++) {
        const cur = indices[i];
        const next = indices[i + 1];
        const endOfGroup =
          next === undefined ||
          next !== cur + 1 ||
          !isSameLine(words[cur], words[next]);
        if (endOfGroup) {
          parts.push(render(words[indices[groupStart]], words[cur]));
          groupStart = i + 1;
        }
      }
    }
    // 下划线一律用实体 2px 矩形绘制，不依赖 ::highlight(pdf-ul) 的 text-decoration。
    // 原因：Tauri WebView2 下 ::highlight() 只稳定绘制 background-color，text-decoration 不绘制，
    // 导致"画下划线"后正文里什么都看不到（底色高亮正常，因为它走 background-color）。
    function pushUnderlines() {
      for (const entry of hlEntries) {
        if (entry.type !== 'underline') continue;
        const [s, e] = entry.range;
        const indices: number[] = [];
        for (let i = s; i <= e && i < words.length; i++) indices.push(i);
        pushMergedSegments(indices, (first, last) => {
          const ov = wordOverflow(last.h);
          const top = Math.round(first.y + first.h + ov.padTop * 0.3);
          const left = Math.round(first.x - ov.padLeft);
          const width = Math.max(2, Math.round(last.x + last.w - first.x) + ov.padW);
          return `<div data-ul-overlay="1" style="position:absolute;pointer-events:none;left:${left}px;top:${top}px;width:${width}px;height:2px;background:#e5a349;border-radius:1px;z-index:2;"></div>`;
        });
      }
    }

    // 底色高亮的实体矩形兜底：Highlight API 依赖 TextLayer 的 span 对齐，
    // 一旦某个词映射不到 span（itemIdx 错位 / 文字层异常），该高亮就整体不显示。
    // 下划线走的正是矩形路径所以一直正常，底色这里补同样的兜底。
    const unmatchedHl: HlEntry[] = [];
    const pushHighlightRects = () => {
      for (const entry of unmatchedHl) {
        const [s, e] = entry.range;
        const indices: number[] = [];
        for (let i = s; i <= e && i < words.length; i++) indices.push(i);
        pushMergedSegments(indices, (first, last) => {
          const ov = wordOverflow(last.h);
          const top = Math.round(first.y - ov.padTop);
          const left = Math.round(first.x - ov.padLeft);
          const width = Math.max(2, Math.round(last.x + last.w - first.x) + ov.padW);
          const height = Math.max(6, Math.round(last.y + last.h - first.y) + ov.padH);
          return `<div style="position:absolute;pointer-events:none;left:${left}px;top:${top}px;width:${width}px;height:${height}px;background:rgba(229,163,73,0.55);border-radius:2px;z-index:1;"></div>`;
        });
      }
    };

    // 生词标记的实体矩形兜底（4.4.32 修复）。
    // 与 DB 底色高亮不同，pdf-mark 此前只走 CSS Highlight API：
    // rangesForIndices() 里 wordIndexToRange() 返回 null 的词会被静默丢弃且无任何兜底，
    // 一旦 TextLayer 的 itemIdx↔textDivs 映射错位/文本编码不一致，部分已标记词就完全不显示。
    // 这里把映射到 span 失败的标记词收集起来，用与 fallback 路线一致的实体矩形补画。
    const unmatchedMark: number[] = [];
    const pushMarkRects = () => {
      pushMergedSegments(unmatchedMark, (first, last) => {
        const ov = wordOverflow(last.h);
        const top = Math.round(first.y - ov.padTop);
        const left = Math.round(first.x - ov.padLeft);
        const width = Math.max(2, Math.round(last.x + last.w - first.x) + ov.padW);
        const height = Math.max(6, Math.round(last.y + last.h - first.y) + ov.padH);
        return `<div style="position:absolute;pointer-events:none;left:${left}px;top:${top}px;width:${width}px;height:${height}px;background:rgba(229,163,73,0.40);border-radius:2px;z-index:1;"></div>`;
      });
    };

    if (useHighlight) {
      // ── 路线 B：CSS Custom Highlight API 精确染色（零 side-bearing 缝隙，Koodo 效果）──
      // 仅负责"底色"类：background-color 是 Highlight API 稳定绘制的属性。
      // 下划线不走这里（text-decoration 不绘制），交给 pushUnderlines 画实体矩形。
      const hlRanges: Range[] = [];
      for (const entry of hlEntries) {
        if (entry.type === 'underline') continue;
        const rs = rangesForRange(entry.range[0], entry.range[1]);
        // 必须每个词都映射到 TextLayer 的 span，少一个就会"高亮缺一块"；
        // 缺任何一块都整体退回实体矩形，避免出现半截底色。
        const expected = Math.max(0, Math.min(entry.range[1], words.length - 1) - entry.range[0] + 1);
        if (rs.length >= expected && expected > 0) hlRanges.push(...rs);
        else unmatchedHl.push(entry);
      }
      // 生词标记：逐词映射，映射到 span 失败的词不丢弃而是记入 unmatchedMark 走实体矩形兜底。
      const markRanges: Range[] = [];
      for (const i of markedIndices) {
        const r = wordIndexToRange(words[i]);
        if (r) markRanges.push(r);
        else unmatchedMark.push(i);
      }
      const sel = selRangeRef.current;
      const selRanges = sel ? rangesForRange(sel[0], sel[1]) : [];
      const HighlightCtor = (window as any).Highlight;
      CSSany.highlights.set('pdf-hl', new HighlightCtor(...hlRanges));
      CSSany.highlights.set('pdf-mark', new HighlightCtor(...markRanges));
      CSSany.highlights.set('pdf-sel', new HighlightCtor(...selRanges));
      if (typeof window !== 'undefined' && (window as any).__pdfDebug !== false) {
        console.log('[PDF overlay] highlight ranges: hl=%d mark=%d unmatchedMark=%d sel=%d', hlRanges.length, markRanges.length, unmatchedMark.length, selRanges.length);
      }
      // 底色高亮由 CSS.highlights 显示；映射失败的部分（高亮/生词标记） + 下划线 + 链接区写入 overlay DOM
      pushUnderlines();
      pushHighlightRects();
      pushMarkRects();
      container.innerHTML = [...parts, ...linkParts].join('');
      return;
    }

    // ── Fallback：不支持 Highlight API 时，退回原坐标覆盖层矩形 ──
    pushUnderlines();
    for (const entry of hlEntries) {
      if (entry.type === 'underline') continue; // 已在 pushUnderlines 处理
      const [s, e] = entry.range;
      const indices: number[] = [];
      for (let i = s; i <= e && i < words.length; i++) indices.push(i);
      pushMergedSegments(indices, (first, last) => {
        const ov = wordOverflow(last.h);
        const top = Math.round(first.y - ov.padTop);
        const left = Math.round(first.x - ov.padLeft);
        const width = Math.max(2, Math.round(last.x + last.w - first.x) + ov.padW);
        const height = Math.max(6, Math.round(last.y + last.h - first.y) + ov.padH);
        return `<div style="position:absolute;pointer-events:none;left:${left}px;top:${top}px;width:${width}px;height:${height}px;background:rgba(229,163,73,0.55);border-radius:2px;z-index:1;"></div>`;
      });
    }
    pushMergedSegments(markedIndices, (first, last) => {
      const ov = wordOverflow(last.h);
      const top = Math.round(first.y - ov.padTop);
      const left = Math.round(first.x - ov.padLeft);
      const width = Math.max(2, Math.round(last.x + last.w - first.x) + ov.padW);
      const height = Math.max(6, Math.round(last.y + last.h - first.y) + ov.padH);
      return `<div style="position:absolute;pointer-events:none;left:${left}px;top:${top}px;width:${width}px;height:${height}px;background:rgba(229,163,73,0.40);border-radius:2px;z-index:1;"></div>`;
    });
    const sel = selRangeRef.current;
    if (sel) {
      const selIndices: number[] = [];
      for (let i = sel[0]; i <= sel[1] && i < words.length; i++) selIndices.push(i);
      pushMergedSegments(selIndices, (first, last) => {
        const ov = wordOverflow(last.h);
        const top = Math.round(first.y - ov.padTop);
        const left = Math.round(first.x - ov.padLeft);
        const width = Math.max(2, Math.round(last.x + last.w - first.x) + ov.padW);
        const height = Math.max(6, Math.round(last.y + last.h - first.y) + ov.padH);
        return `<div data-sel-overlay="1" style="position:absolute;pointer-events:none;left:${left}px;top:${top}px;width:${width}px;height:${height}px;background:rgba(229,163,73,0.25);border-radius:2px;z-index:3;"></div>`;
      });
    }
    parts.push(...linkParts);
    container.innerHTML = parts.join('');
  }, []);

  // ===== 安全网与性能优化 =====
  // 之前每帧都重绘整张覆盖层——开启侧边栏时父组件重渲染会触发全量重绘，
  // 每次都是 O(N) 字符串拼接 + 一次 innerHTML 大块替换，N 较大时（500+ 词）会卡顿。
  //
  // 本轮改造：
  // 1) useLayoutEffect 仅在 words/标记/高亮变化时重绘，不依赖父组件每次重渲染
  // 2) 拖拽中（onMove）走"仅选区增量更新"路径，避免每帧全量重绘
  // 3) 移除"主动+被动双层防护"——那种方案在 500 词页面上就是 60fps 全量重绘，正是慢的根因
  //
  // 注："高亮消失"问题的根因不在覆盖层本身，而在于父组件（Reader）每次 setState
  // （如 setSelectedText / setShowSidebar）导致 memo 比较失败 → 整个 PDFCanvasViewer 重挂载 → 状态被清。
  // 修复点已转向 Reader 侧：selectedText 改为 ref + 显式 setState 时机。

  // Re-draw overlays when the container or its parent size changes (e.g. sidebar opens/closes)
  // 注意：仅在容器尺寸真正改变时（如侧边栏开关）触发，绝不与鼠标事件挂钩
  useEffect(() => {
    const target = outerRef.current || containerRef.current;
    if (!target) return;
    if (typeof ResizeObserver === 'undefined') return;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      if (raf) return; // 节流：每帧最多重绘一次
      raf = requestAnimationFrame(() => {
        raf = 0;
        drawAllOverlays();
      });
    });
    ro.observe(target);
    return () => {
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
    // 4.4.19：必须依赖 loading。首次渲染 loading=true，下面的 `if (loading) return`
    // 会早退到 spinner，主渲染 JSX（及其 ref）根本没挂载 → 这个 effect 拿不到 target
    // 而直接 return；加载完 setLoading(false) 后若依赖不变，effect 不会重跑 → 永久失效。
  }, [drawAllOverlays, loading]);

  // ===== 关键：拦截 onMouseUp 全局冒泡，避免 React 在 onUp 后重渲染时意外重置覆盖层 =====
  // 当用户在 PDF 内 mousedown 后，浏览器原生 selection 仍可能存在；
  // 如果在 mouseup 之前页面有微小的 layout 抖动（侧边栏宽度变化、字体加载等），
  // 浏览器原生 drag-to-select 会显示一个蓝色 selection 框覆盖到我们的覆盖层之上，
  // 视觉上像"涂了一层橙色"——但那其实是浏览器原生的蓝色 + 我们橙色覆盖叠加。
  //
  // 解决：在 onUp 之前 e.preventDefault() 阻止浏览器原生 selection 接管。
  // 同时使用 `user-select: none` 配合 pointer-events 仅在拖拽期间临时禁用。
  // 但更简单的方案：在 onDown 时清掉任何现存浏览器 selection。
  // 见 onDown 内部。

  // ===== Hit test =====
  // 关键修复：pdf.js 文本层词框常有重叠，不能简单返回"第一个命中的词"。
  // 必须在所有命中的词中选中心点最近的那个，否则拖拽时可能错误包含相邻单词。
  const hitTest = useCallback((clientX: number, clientY: number): number => {
    const container = containerRef.current;
    if (!container) return -1;
    const rect = container.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const words = wordsRef.current;
    if (!words.length) return -1;

    // Step 1: 收集所有包含该点的词，选中心最近的（解决重叠词框误判）
    let best = -1, bestDist = Infinity;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (x >= w.x && x <= w.x + w.w && y >= w.y && y <= w.y + w.h) {
        const cx = w.x + w.w / 2;
        const cy = w.y + w.h / 2;
        const d = (x - cx) ** 2 + (y - cy) ** 2;
        if (d < bestDist) { bestDist = d; best = i; }
      }
    }
    if (best >= 0) return best;

    // Step 2: 回退——最近邻
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const d = Math.abs(x - (w.x + w.w / 2)) + Math.abs(y - (w.y + w.h / 2)) * 2;
      if (d < bestDist) { bestDist = d; best = i; }
    }
    return bestDist < 40 ? best : -1;
  }, []);

  // ===== Mouse handlers =====
  // 性能优化：拖拽过程中（onMove）只更新 selRangeRef，**不调用** drawAllOverlays。
  // 改为用一个轻量级"仅重绘选中段"的路径——如果容器中已有选中段 div 就只更新它，
  // 否则才走全量重绘。这样 500 词页面拖拽也不会卡。
  //
  // 全量重绘只在以下时机触发：
  //   - mousedown（开始选择）
  //   - mouseup（结束选择，需要清掉高亮指示）
  //   - 翻页/缩放/高亮数据变化
  const renderSelOnly = useCallback(() => {
    const CSSany = (window as any).CSS;
    const supportsHighlight = !!CSSany && !!CSSany.highlights;
    const useHighlight = supportsHighlight && textSpansRef.current.length > 0;
    const words = wordsRef.current;
    if (!words || words.length === 0) {
      if (!supportsHighlight) {
        const c = overlayContainerRef.current;
        if (c) c.querySelectorAll('[data-sel-overlay]').forEach((n: any) => n.remove());
      }
      return;
    }
    const sel = selRangeRef.current;

    if (useHighlight) {
      // 仅重建 pdf-sel，不影响已设的 hl/mark 高亮（性能优于全量重绘）
      CSSany.highlights.delete('pdf-sel');
      if (sel) {
        const ranges: Range[] = [];
        for (let i = sel[0]; i <= sel[1] && i < words.length; i++) {
          const r = wordIndexToRange(words[i]);
          if (r) ranges.push(r);
        }
        CSSany.highlights.set('pdf-sel', new (window as any).Highlight(...ranges));
      }
      return;
    }

    // Fallback：原矩形 div 逻辑
    const container = overlayContainerRef.current;
    if (!container) return;
    const olds = container.querySelectorAll('[data-sel-overlay]');
    for (let i = 0; i < olds.length; i++) olds[i].remove();
    if (!sel) return;
    const [s, e] = sel;
    if (s < 0 || e >= words.length) return;
    const selIndices: number[] = [];
    for (let i = s; i <= e; i++) selIndices.push(i);
    let groupStart = 0;
    for (let i = 0; i < selIndices.length; i++) {
      const cur = selIndices[i];
      const next = selIndices[i + 1];
      const endOfGroup = next === undefined || next !== cur + 1 || !isSameLine(words[cur], words[next]);
      if (endOfGroup) {
        const first = words[selIndices[groupStart]];
        const last = words[cur];
        const ov = wordOverflow(last.h);
        const top = Math.round(first.y - ov.padTop);
        const left = Math.round(first.x - ov.padLeft);
        const width = Math.max(2, Math.round(last.x + last.w - first.x) + ov.padW);
        const height = Math.max(6, Math.round(last.y + last.h - first.y) + ov.padH);
        const div = document.createElement('div');
        div.setAttribute('data-sel-overlay', '1');
        div.style.cssText = `position:absolute;pointer-events:none;left:${left}px;top:${top}px;width:${width}px;height:${height}px;background:rgba(229,163,73,0.25);border-radius:2px;z-index:3;`;
        container.appendChild(div);
        groupStart = i + 1;
      }
    }
  }, []);

  const onDown = useCallback((e: React.MouseEvent) => {
    // 阻止浏览器原生 selection（蓝色高亮）。我们的橙色覆盖层会自己画。
    e.preventDefault();
    // 清除任何遗留的浏览器原生 selection
    try { window.getSelection()?.removeAllRanges(); } catch { /* noop */ }
    const idx = hitTest(e.clientX, e.clientY);
    dragRef.current = { startIdx: idx, active: idx >= 0 };
    selRangeRef.current = idx >= 0 ? [idx, idx] : null;
    // 只画/清选区，绝不重绘整张覆盖层（避免"满页变橙"+ 性能灾难）
    renderSelOnly();
  }, [hitTest, renderSelOnly]);

  const onMove = useCallback((e: React.MouseEvent) => {
    if (!dragRef.current.active) return;
    const idx = hitTest(e.clientX, e.clientY);
    if (idx >= 0) {
      selRangeRef.current = [Math.min(dragRef.current.startIdx, idx), Math.max(dragRef.current.startIdx, idx)];
      // 仅重绘选区（O(1)），不动高亮/标记
      renderSelOnly();
    }
  }, [hitTest, renderSelOnly]);

  const onUp = useCallback(() => {
    if (!dragRef.current.active) return;
    dragRef.current.active = false;

    const range = selRangeRef.current;
    // 清空选区 ref，再 renderSelOnly() 把对应 div 移除
    selRangeRef.current = null;
    renderSelOnly();
    // 兜底：移除任何浏览器原生 selection
    try { window.getSelection()?.removeAllRanges(); } catch { /* noop */ }

    if (!range) return;
    const [s, en] = range;
    const words = wordsRef.current;
    if (!words.length) return;

    const parts: string[] = [];
    for (let i = s; i <= en && i < words.length; i++) {
      if (i > s && words[i - 1].joinsNext) {
        // 行末断词续接：把下一行续词直接拼回（如 "doc" + "trines" → "doctrines"），
        // 去掉换行产生的连字符与缝隙，避免选中文本出现 "doctrines-" 这种去不掉的连字符。
        parts[parts.length - 1] += words[i].text;
      } else {
        parts.push(words[i].text);
      }
    }
    const text = parts.join(' ').trim();
    if (text.length < 1) return;

    // 上下文基于视觉位置动态提取，完全绕开字符偏移量（避免"找到页面其他位置同名词"的问题）
    const sentence = extractSentenceAt(words, s) || text;
    // 同时把选中的词索引区间传给父组件，便于持久化为 startIndex/endIndex，
    // 这样再次加载时能通过索引精确定位（解决"同一页多次出现相同文本时总匹配第一个"的问题）。
    if (typeof onTextSelect === 'function') {
      try { onTextSelect(text, sentence, range); } catch (e) { /* ignore */ }
    }
  }, [onTextSelect, renderSelOnly]);

  // ===== Link annotation click handler =====
  const handleLinkClick = useCallback(async (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    const linkIdx = target.getAttribute('data-link-idx');
    if (linkIdx === null) return;

    e.stopPropagation();
    e.preventDefault();

    const link = linkAnnotationsRef.current[Number(linkIdx)];
    if (!link) return;

    if (link.url) {
      try { window.open(link.url, '_blank'); } catch (err) { console.error('打开链接失败:', err); }
      return;
    }

    if (link.dest && pdfRef.current && destResolverRef.current) {
      // 4.4.20：统一走 pdfDest.resolveDestToPage。
      // 旧代码直接 `getPageIndex(destArray[0])`，dest[0] 是纯数字时 pdfjs 会抛错，
      // 被 catch 静默吞掉 → 页内链接（目录页、脚注、交叉引用）点了没反应。
      const page = await destResolverRef.current(link.dest);
      if (page != null) {
        onPageChangeRef.current?.(page);
      } else {
        console.warn('[PDF] 链接目标无法解析，已忽略:', link.dest);
      }
    }
  }, []);

  // ===== Zoom =====
  const zoomIn = useCallback(() => setScale(s => Math.min(MAX_SCALE, Math.round((s + 0.2) * 10) / 10)), []);
  const zoomOut = useCallback(() => setScale(s => Math.max(MIN_SCALE, Math.round((s - 0.2) * 10) / 10)), []);
  const zoomFit = useCallback(() => {
    const c = containerRef.current;
    if (!c || !pdfRef.current) return;
    const cw = c.clientWidth - 48;
    pdfRef.current.getPage(pageNum).then(p => {
      const uv = p.getViewport({ scale: 1 });
      setScale(Math.max(0.5, Math.min(2.5, Math.round((cw / uv.width) * 10) / 10)));
    }).catch(() => {});
  }, [pageNum]);

  // ===== Wheel: page turn when content fits, native scroll when zoomed in =====
  const pageNumRef = useRef(pageNum);
  pageNumRef.current = pageNum;
  const totalPagesRef = useRef(totalPages);
  totalPagesRef.current = totalPages;
  const onPageChangeRef = useRef(onPageChange);
  onPageChangeRef.current = onPageChange;

  useEffect(() => {
    const el = overlayContainerRef.current || containerRef.current;
    if (!el) return;
    // Find the nearest scrollable ancestor (the outer wrapper with overflow:auto)
    const scrollParent = (el.parentElement as HTMLElement) || el;
    let cooldown = false;

    const handler = (e: WheelEvent) => {
      // Only handle vertical scroll
      if (Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
      if (Math.abs(e.deltaY) < 15) return;

      const canScrollY = scrollParent.scrollHeight > scrollParent.clientHeight + 1;

      if (canScrollY && scale > 1.5) {
        // Content is zoomed in and overflows — let native scrolling work
        // Don't call preventDefault, allow normal scroll behavior
        return;
      }

      // Content fits or only slightly zoomed — use wheel for page turn
      e.preventDefault();
      e.stopPropagation();
      if (cooldown) return;
      cooldown = true;
      setTimeout(() => { cooldown = false; }, 350);
      const pn = pageNumRef.current;
      const tp = totalPagesRef.current;
      if (e.deltaY > 0) {
        if (pn < tp) onPageChangeRef.current?.(pn + 1);
      } else {
        if (pn > 1) onPageChangeRef.current?.(pn - 1);
      }
    };
    // Capture phase to intercept before bubbling
    el.addEventListener('wheel', handler, { passive: false, capture: true });
    return () => el.removeEventListener('wheel', handler, { capture: true });
    // 4.4.19：同上，加 loading。pageNum/totalPages/onPageChange 已用 ref 规避，不必入依赖。
  }, [scale, loading]);

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey) {
        if (e.key === '=' || e.key === '+') { e.preventDefault(); zoomIn(); }
        else if (e.key === '-') { e.preventDefault(); zoomOut(); }
        else if (e.key === '0') { e.preventDefault(); zoomFit(); }
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [zoomIn, zoomOut, zoomFit]);

  // Capture mousedown on link areas before React's synthetic handlers fire
  useEffect(() => {
    const container = overlayContainerRef.current;
    if (!container) return;
    container.addEventListener('mousedown', handleLinkClick, true);
    return () => container.removeEventListener('mousedown', handleLinkClick, true);
    // 4.4.19：同上，加 loading。
  }, [handleLinkClick, loading]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20">
        <div className="animate-spin w-8 h-8 border-2 border-[#e5a349] border-t-transparent rounded-full" />
        <span className="ml-3 text-white/60">加载 PDF...</span>
      </div>
    );
  }
  if (error) return <div className="text-center py-20"><p className="text-red-400">{error}</p></div>;
  if (renderError) return <div className="text-center py-20"><p className="text-red-400">{renderError}</p></div>;

  return (
    <div ref={outerRef} className="relative w-full flex justify-center select-none" style={{ minHeight: '600px', maxHeight: 'calc(100vh - 120px)', overflow: 'auto', paddingBottom: '64px' }}
      onMouseDown={onDown}
      onMouseMove={onMove}
      onMouseUp={onUp}
    >
      <div ref={containerRef} className="relative inline-block">
        <canvas ref={canvasRef} className="block shadow-lg" style={{ cursor: 'text' }} />
        {/* 真实文字层（pdf.js TextLayer）：透明 DOM 文字，仅作 CSS Custom Highlight API 的染色载体，
            文字由底层 Canvas 显示，避免重影；pointer-events:none 让命中走外层 handler。 */}
        <div ref={textLayerContainerRef} className="pdf-text-layer absolute inset-0 pointer-events-none" style={{ userSelect: 'none' }} />
        {/* 覆盖层：无 JSX 子节点，absolute inset-0 相对 canvas 外层对齐词坐标；
            pointer-events-none 让鼠标事件穿透到 canvas，由 outerRef 的 handler 处理。
            user-select:none 阻止浏览器原生蓝色 selection 出现——这是"涂橙"的真凶之一。 */}
        <div ref={overlayContainerRef} className="absolute inset-0 pointer-events-none" style={{ userSelect: 'none' }} />
      </div>

      {/* Bottom toolbar */}
      <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 bg-[#282b2f]/95 backdrop-blur-sm px-5 py-2.5 rounded-full border border-white/10 shadow-2xl">
        <button onClick={() => onPageChange?.(Math.max(1, pageNum - 1))} disabled={pageNum <= 1}
          className="text-white/70 hover:text-white disabled:opacity-30 p-1">
          <ChevronLeft className="w-4 h-4" />
        </button>
        <span className="text-white/80 text-sm font-medium min-w-[70px] text-center select-none">{pageNum} / {totalPages}</span>
        <button onClick={() => onPageChange?.(Math.min(totalPages, pageNum + 1))} disabled={pageNum >= totalPages}
          className="text-white/70 hover:text-white disabled:opacity-30 p-1">
          <ChevronRight className="w-4 h-4" />
        </button>
        <div className="w-px h-5 bg-white/15 mx-1" />
        <button onClick={zoomOut} disabled={scale <= MIN_SCALE}
          className="text-white/70 hover:text-white disabled:opacity-30 p-1" title="缩小 (Ctrl+-)">
          <ZoomOut className="w-4 h-4" />
        </button>
        <span className="text-white/60 text-xs min-w-[42px] text-center select-none">{Math.round(scale * 100)}%</span>
        <button onClick={zoomIn} disabled={scale >= MAX_SCALE}
          className="text-white/70 hover:text-white disabled:opacity-30 p-1" title="放大 (Ctrl++)">
          <ZoomIn className="w-4 h-4" />
        </button>
        <button onClick={zoomFit}
          className="text-white/70 hover:text-white p-1" title="自适应 (Ctrl+0)">
          <Maximize className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
});

// ===== Build word boxes =====
function buildBoxes(items: any[], viewport: pdfjs.PageViewport): WordBox[] {
  const words: WordBox[] = [];
  const textItems: Array<{ rawStr: string; cleanStr: string; transform: number[]; width: number; charWidths?: number[]; spanIdx: number }> = [];

  // spanIndex 须与 pdf.js TextLayer 的 textDivs 严格对齐：TextLayer 为每个"含 str 的
  // textContent item"（含空串 str）生成一个 span，故此处凡 typeof item.str==='string' 都计一个槽位。
  let spanIndex = 0;
  for (const item of items) {
    if (!item || typeof item.str !== 'string') continue;
    const itemSpanIdx = spanIndex++;
    const rawStr = item.str;
    const cleanStr = clean(rawStr);
    if (!cleanStr || !item.transform) continue; // 不产 WordBox，但槽位已计入以保持对齐
    textItems.push({ rawStr, cleanStr, transform: item.transform, width: item.width || 0, charWidths: item.chars || item.charWidths, spanIdx: itemSpanIdx });
  }
  if (textItems.length === 0) return [];

  // NOTE: sentence 字段在 buildBoxes 阶段留空，
  // 改为在选中时通过 extractSentenceAt() 基于视觉位置动态提取，
  // 彻底避免字符偏移量累计误差导致找到错误的上下文。
  // 纯粹由符号 / 标点组成、无可词化内容的 textContent item（如独立成行的公式
  // "∑_{i=1}^n a_i"）不产 WordBox，否则 hitTest 会把符号当成可点词；其原始文本
  // 暂存于此，接到下一个产词 item 的 pre 上，确保语境里公式不丢。
  let orphanSymbols = '';
  for (const item of textItems) {
    const tx = pdfjs.Util.transform(viewport.transform, item.transform);
    const fontH = Math.hypot(tx[0], tx[1]);
    if (fontH <= 0) continue;

    const wordMatches = [...item.cleanStr.matchAll(/[^\s\p{P}\p{S}]+(?:[-'\u2010-\u2015][^\s\p{P}\p{S}]+)*/gu)];
    if (wordMatches.length === 0) {
      orphanSymbols += item.rawStr + ' ';
      continue;
    }
    // 换行断词：pdf.js 把 "well-" + "known" 拆成两个 text item（前半 item 以连字符结尾）。
    // 若不保留连字符，前半词会变成 "well"，compoundNorm 的续词判断（/[-]$/）失效，
    // 两段永远接不成 "well-known"，标记/高亮就整体丢失。这里把 item 末尾的连字符并入前半词。
    const itemEndsWithHyphen = HYPHEN_RE.test(item.rawStr.slice(-1));
    // ⚠️ 4.4.33 修复：joinsNext 只能标记 item 内「最后一个词」（真正紧邻行末连字符的那个）。
    // 此前把 itemEndsWithHyphen 套给 item 内每个词：如 Tao《Analysis I》p18 的
    // "the qualitative and quantitative behavior of these objects. Real analy-" 整条 item 以
    // "analy-" 结尾，导致 qualitative / quantitative 等中间词全部 joinsNext=true，
    // compoundNorm 被拼成 "quantitativebehavioroftheseobjectsrealanalysis"，
    // 与标记词 "quantitative" 永远不匹配 → 部分已标记词不高亮。
    const lastMatchIdx = wordMatches.length - 1;
    // 语境重建：跟踪本 item 内上一个词结束的 rawStr 偏移，用于切出词间原始片段
    // （空格 / 标点 / 数学符号），见 WordBox.pre / post。
    let prevRawEnd = 0;
    for (let matchIdx = 0; matchIdx < wordMatches.length; matchIdx++) {
      const match = wordMatches[matchIdx];
      const rawWord = match[0];
      const cleanStart = match.index!;
      const cleanEnd = cleanStart + rawWord.length;

      // 断词续接：行末 hyphenation（"doc-" / "reason-"）的连字符是换行包装产生的，
      // 不属于词本身。这里只记 joinsNext 标志供续词判断/选中文本合并使用，
      // 绝不再把连字符并回 word.text（否则高亮文本会带 "doctrines-"，且视觉框会盖到
      // 行末那个连字符字形导致高亮渲染异常）。同词内的真连字符（"well-known"）
      // item 不以连字符结尾，itemEndsWithHyphen 为 false，原样保留。
      const word = rawWord;

      let cleanPos = 0, rawStart = -1, rawEnd = item.rawStr.length;
      for (let ri = 0; ri < item.rawStr.length; ri++) {
        if (cleanPos === cleanStart) rawStart = ri;
        if (!/[\u00AD\u200B-\u200F\u2060\uFEFF]/.test(item.rawStr[ri])) cleanPos++;
        if (cleanPos === cleanEnd) { rawEnd = ri + 1; break; }
      }
      if (rawStart < 0) rawStart = 0;
      // 词间原始片段：正则只取字母数字词，标点与 ∈ ∀ ∑ ∫ ≤ ≥ ≠ → ∞ 等数学符号
      // 全被排除，只剩在这里。语境文本靠 pre + text + post 才能完整还原原句。
      const gap = item.rawStr.slice(prevRawEnd, Math.max(prevRawEnd, rawStart));
      const preText = matchIdx === 0 && orphanSymbols ? orphanSymbols + gap : gap;
      if (matchIdx === 0) orphanSymbols = '';
      const postText = matchIdx === lastMatchIdx ? item.rawStr.slice(rawEnd) : undefined;
      prevRawEnd = rawEnd;
      // 注：不再因续词把 rawEnd 延伸到连字符——连字符字形由行末换行处理，
      // 高亮只盖真实词字母，避免延伸到错位的连字符位置。

      let prefixWidth = 0, wordWidth = 0;
      const totalScaledWidth = item.width * viewport.scale;
      if (item.charWidths && item.charWidths.length === item.rawStr.length) {
        const totalCharW = item.charWidths.reduce((a: number, b: number) => a + b, 0);
        const s2 = totalCharW > 0 ? totalScaledWidth / totalCharW : 0;
        for (let i = 0; i < rawStart; i++) prefixWidth += item.charWidths[i] * s2;
        for (let i = rawStart; i < rawEnd; i++) wordWidth += item.charWidths[i] * s2;
      } else {
        const totalCleanLen = item.cleanStr.length;
        if (totalCleanLen > 0) {
          const charW = totalScaledWidth / totalCleanLen;
          prefixWidth = cleanStart * charW;
          wordWidth = (cleanEnd - cleanStart) * charW;
        }
      }

      const cos = fontH > 0 ? tx[0] / fontH : 1;
      const sin = fontH > 0 ? tx[1] / fontH : 0;
      const startX = tx[4] + prefixWidth * cos;
      const startY = tx[5] + prefixWidth * sin;

      // 字体度量修正：pdf.js 的 transform 返回 em box 高度，
      // 但 Canvas 渲染的实际字形(glyph)几乎占满整个 em box。
      // 旧值 ascent=0.65/descent=0.15 (总高80%) 偏小，导致高亮盖不住文字。
      const ascent = fontH * 0.78;   // 覆盖大写字母 + ascender
      const descent = fontH * 0.22;  // 覆盖 descender (g, j, p, q, y)

      words.push({
        text: word,
        x: startX,
        y: startY - ascent,
        w: wordWidth,
        h: ascent + descent,
        sentence: '', // 留空，选中时动态提取
        itemIdx: item.spanIdx,
        rawStart,
        rawEnd,
        joinsNext: itemEndsWithHyphen && matchIdx === lastMatchIdx,
        pre: preText,
        post: postText,
      });
    }
  }
  return words;
}

/**
 * 基于原始 textContent 重建所选词所在的句子（4.4.34）。
 *
 * 旧实现先把「视觉段落」整段词收集起来（前后各最多 200 词）拼成文本再切句；
 * 数学文本句点稀少，切句常失败 → 兜底直接返回整段（截 300 字符），
 * 用户看到「把整个段落抓进单词本」。且旧文本由 WordBox.text 拼成，词切分正则
 * 排除了 \p{S}，∈ ∀ ∑ ∫ ≤ ≥ ≠ → ∞ 等数学符号全部丢失，语境支离破碎。
 *
 * 4.4.36：只取目标词前后各 CONTEXT_WINDOW_WORDS 个词的窗口（60 → 120，保证长句
 * 能被完整重建），用 WordBox 的 pre / text / post 重建原始文本（含空格、标点、
 * 数学符号），行间距突变处插入**空行**作为段落边界，最后交给
 * extractContextWithNeighbors() 做「整句 + 前后各一句」装配，绝不切半句。
 * 符号只进入语境文本，绝不进入 WordBox.text（选词 / 高亮 / 查词链路不受影响）。
 */
const CONTEXT_WINDOW_WORDS = 120;

function extractSentenceAt(words: WordBox[], targetIdx: number): string {
  if (!words.length || targetIdx < 0 || targetIdx >= words.length) return '';

  const target = words[targetIdx];
  const avgH = target.h || 1;
  const start = Math.max(0, targetIdx - CONTEXT_WINDOW_WORDS);
  const end = Math.min(words.length - 1, targetIdx + CONTEXT_WINDOW_WORDS);

  let full = '';
  let targetOffset = -1;
  for (let i = start; i <= end; i++) {
    const w = words[i];
    const pre = w.pre || '';
    if (i > start) {
      const prev = words[i - 1];
      const rowGap = w.y - (prev.y + prev.h);
      if (rowGap > avgH * 1.5) {
        // 行间距突变 = 段落边界。⚠️ 必须插**空行**（'\n\n'）：单个换行在 4.4.36 的
        // 分句器里只当空格（TXT / EPUB 硬换行不能用它切句），只有空行才是段界。
        full += '\n\n';
      } else if (w.itemIdx !== prev.itemIdx
        && full && !/\s$/.test(full) && !/^\s/.test(pre)) {
        // 跨 textContent item 补一个视觉空格；同 item 内词间距由 pre 自带。
        full += ' ';
      }
    }
    full += pre;
    if (i === targetIdx) targetOffset = full.length;
    full += w.text;
    if (w.post) full += w.post;
  }

  if (targetOffset < 0) return target.text;
  return extractContextWithNeighbors(full, targetOffset, target.text.length).text || target.text;
}

function findRange(words: WordBox[], target: string): [number, number] | null {
  if (!target || !words.length) return null;
  // 统一规范化：去除零宽字符 + 多空白折叠为一个空格
  const normTarget = target.toLowerCase().replace(/[\s\u00AD\u200B-\u200F\u2060\uFEFF]+/g, ' ').trim();
  if (!normTarget) return null;

  const targetWords = normTarget.split(' ');
  // 同时构建带标点和去标点两个版本的词表，优先精确匹配再回退去标点
  const wordTexts = words.map(w => w.text.toLowerCase());
  const wordTextsNoPunct = wordTexts.map(t => t.replace(/[\p{P}\p{S}]/gu, ''));
  const targetWordsNoPunct = targetWords.map(t => t.replace(/[\p{P}\p{S}]/gu, '')).filter(t => t.length > 0);

  // 方法1（优先）：按单词边界精确匹配
  for (let start = 0; start <= wordTexts.length - targetWords.length; start++) {
    let match = true;
    for (let j = 0; j < targetWords.length; j++) {
      if (wordTexts[start + j] !== targetWords[j]) {
        match = false;
        break;
      }
    }
    if (match) return [start, start + targetWords.length - 1];
  }

  // 方法1b：去标点后匹配（处理选中文本包含标点的情况，如 "Hello," vs word box "hello"）
  if (targetWordsNoPunct.length > 0) {
    for (let start = 0; start <= wordTextsNoPunct.length - targetWordsNoPunct.length; start++) {
      let match = true;
      for (let j = 0; j < targetWordsNoPunct.length; j++) {
        if (wordTextsNoPunct[start + j] !== targetWordsNoPunct[j]) {
          match = false;
          break;
        }
      }
      if (match) return [start, start + targetWordsNoPunct.length - 1];
    }
  }

  // 方法2（回退）：滑动窗口拼接匹配，适用于跨词合并的文本
  let bestRange: [number, number] | null = null;
  for (let start = 0; start < words.length; start++) {
    let combined = '';
    for (let end = start; end < Math.min(start + 40, words.length); end++) {
      if (end > start) combined += ' ';
      combined += words[end].text;
      if (combined.toLowerCase() === normTarget) {
        const curLen = end - start;
        const bestLen = bestRange ? bestRange[1] - bestRange[0] : Infinity;
        if (curLen < bestLen) bestRange = [start, end];
        break;
      }
      // 也尝试去标点后的拼接
      const combinedNoPunct = combined.replace(/[\p{P}\p{S}]/gu, '').toLowerCase();
      if (combinedNoPunct === normTarget.replace(/[\p{P}\p{S}]/gu, '')) {
        const curLen = end - start;
        const bestLen = bestRange ? bestRange[1] - bestRange[0] : Infinity;
        if (curLen < bestLen) bestRange = [start, end];
        break;
      }
      if (combined.length > normTarget.length + 20) break;
    }
  }
  return bestRange;
}

/**
 * 解析已保存高亮的词索引区间。
 * 优先使用持久化的 startIndex/endIndex（精确锚定到用户当时选中的那个出现位置，
 * 即使同一页该文本多次出现也不会错位）；缺失时回退到文本匹配 findRange。
 */
function resolveHighlightRange(
  words: WordBox[],
  h: { text?: string; startIndex?: number; endIndex?: number },
): [number, number] | null {
  if (
    h.startIndex != null &&
    h.endIndex != null &&
    h.startIndex >= 0 &&
    h.endIndex >= h.startIndex &&
    h.endIndex < words.length
  ) {
    // 锚点校验：该区间拼出的文本若与保存文本对不上（词切分变化 / 索引陈旧 / 缩放重建后
    // 词序不同），说明锚点已失效 —— 退回文本匹配，避免"画在别处"或"干脆不画"。
    if (h.text) {
      const norm = (s: string) =>
        s.toLowerCase()
          .replace(/[\s\u00AD\u200B-\u200F\u2060\uFEFF]+/g, ' ')
          .replace(/[\p{P}\p{S}]/gu, '')
          .trim();
      const joined = words.slice(h.startIndex, h.endIndex + 1).map(w => w.text).join(' ');
      const nj = norm(joined);
      const nt = norm(h.text);
      if (nj && nt && !nj.includes(nt)) return findRange(words, h.text);
    }
    return [h.startIndex, h.endIndex];
  }
  if (h.text) return findRange(words, h.text);
  return null;
}

export { PDFCanvasViewer };
export default PDFCanvasViewer;

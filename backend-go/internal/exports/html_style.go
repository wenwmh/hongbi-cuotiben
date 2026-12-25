package exports

import (
	"context"
	"encoding/base64"
	"fmt"
	"html"
	"io"

	"github.com/wenwmh/hongbi-cuotiben/backend-go/internal/storage"
)

const printableHTMLCSS = `<style>
  :root {
    --ink: #0F172A; --ink-2: #475569; --ink-3: #64748B;
    --brand: #1D4ED8; --brand-tint: #EFF5FF;
    --wrong: #C83E2B; --wrong-tint: #FEF2F2;
    --border: #DCE3EE; --bg: #F5F7FA;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 24px; background: var(--bg); color: var(--ink);
    font-family: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
    line-height: 1.65; font-size: 14px;
  }
  .sheet { max-width: 820px; margin: 0 auto; background: #FFF; border: 1px solid var(--border); border-radius: 6px; padding: 28px 32px; }
  .doc-header { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; border-bottom: 2px solid var(--brand); padding-bottom: 14px; margin-bottom: 20px; }
  .doc-title { margin: 0; font-size: 20px; font-weight: 700; color: var(--ink); }
  .doc-sub { margin: 4px 0 0; font-size: 12px; color: var(--ink-2); }
  .doc-meta { display: flex; flex-wrap: wrap; gap: 12px; font-size: 12px; color: var(--ink-2); text-align: right; }
  .doc-meta strong { color: var(--ink); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .q-card { border: 1px solid var(--border); border-radius: 6px; padding: 14px 16px; margin-bottom: 16px; break-inside: avoid; }
  .q-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; border-bottom: 1px solid var(--border); padding-bottom: 8px; margin-bottom: 10px; }
  .q-title { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
  .q-index { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--ink-3); font-weight: 600; }
  .q-no { font-weight: 700; font-size: 15px; color: var(--ink); }
  .q-score { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 700; color: var(--wrong); font-size: 13px; }
  .badge { display: inline-block; padding: 1px 6px; border-radius: 3px; font-size: 11px; font-weight: 600; border: 1px solid var(--border); }
  .badge-page { background: #F8FAFD; color: var(--ink-2); }
  .badge-verdict { background: var(--wrong-tint); color: var(--wrong); border-color: #FECACA; }
  .badge-tag { background: var(--brand-tint); color: var(--brand); border-color: #BFDBFE; }
  .section { margin-bottom: 10px; }
  .section-label { font-size: 11px; font-weight: 600; color: var(--ink-3); margin-bottom: 3px; }
  .math-block { background: #F8FAFD; border: 1px solid var(--border); border-radius: 4px; padding: 8px 10px; white-space: pre-wrap; word-break: break-word; }
  .q-figure { margin: 10px 0 0; padding: 8px; border: 1px solid var(--border); border-radius: 4px; background: #FFF; text-align: center; break-inside: avoid; }
  .q-figure img, .q-figure-svg svg { display: block; max-width: 100%; max-height: 260px; width: auto; height: auto; margin: 0 auto; object-fit: contain; }
  .q-figure-caption { margin-top: 6px; font-size: 11px; color: var(--ink-3); }
  .wrong-box { background: var(--wrong-tint); border-left: 3px solid var(--wrong); border-radius: 3px; padding: 6px 10px; white-space: pre-wrap; word-break: break-word; }
  .step-list, .rubric-loss, .ans-rubric { margin: 6px 0 0; padding-left: 20px; font-size: 13px; color: var(--ink-2); }
  .option-list { margin: 8px 0 0; padding-left: 18px; list-style: none; font-size: 13px; color: var(--ink); }
  .option-list li { margin-bottom: 3px; }
  .option-grid { margin: 10px 0 0; padding: 0; list-style: none; display: grid; gap: 10px; }
  .option-grid-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .option-grid-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .option-grid-1 { grid-template-columns: 1fr; }
  .option-card { border: 1px solid var(--border); border-radius: 5px; background: #FFF; padding: 8px; display: flex; flex-direction: column; align-items: center; gap: 6px; break-inside: avoid; }
  .option-key { align-self: flex-start; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 700; font-size: 12px; color: var(--brand); }
  .option-body { width: 100%; display: flex; flex-direction: column; align-items: center; gap: 4px; }
  .option-fig img, .option-fig-svg svg { display: block; max-width: 100%; max-height: 120px; width: auto; height: auto; margin: 0 auto; object-fit: contain; }
  .option-text { font-size: 12px; color: var(--ink); text-align: center; word-break: break-word; }
  .part-list { margin-top: 8px; display: flex; flex-direction: column; gap: 6px; }
  .part-item { padding: 6px 10px; border-left: 2px solid var(--brand); background: #FAFBFD; border-radius: 0 4px 4px 0; }
  .part-stem { white-space: pre-wrap; word-break: break-word; }
  .comment-text { margin: 0; color: var(--ink-2); white-space: pre-wrap; }
  .muted { color: var(--ink-3); font-size: 12px; }
  .redo-box { margin-top: 12px; min-height: 108px; border: 1px dashed #94A3B8; border-radius: 4px; padding: 8px 10px; background: repeating-linear-gradient(to bottom, transparent 0, transparent 27px, #EEF2F7 27px, #EEF2F7 28px); }
  .redo-label { font-size: 11px; color: var(--ink-3); background: #FFF; display: inline-block; padding: 0 4px; }
  .answer-appendix { margin-top: 24px; border-top: 2px dashed var(--border); padding-top: 16px; }
  .answer-appendix summary { cursor: pointer; font-weight: 700; color: var(--brand); font-size: 14px; margin-bottom: 12px; }
  .ans-item { border: 1px solid var(--border); border-radius: 4px; padding: 10px 12px; margin-bottom: 10px; background: #F8FAFD; break-inside: avoid; }
  .ans-title { font-weight: 700; font-size: 13px; margin-bottom: 4px; }
  .ans-main, .ans-sub { font-size: 13px; color: var(--ink-2); white-space: pre-wrap; word-break: break-word; }
  .ans-sub { margin-top: 4px; }
  .toolbar { max-width: 820px; margin: 0 auto 12px; display: flex; justify-content: flex-end; gap: 8px; }
  .print-btn { border: 1px solid var(--brand); background: var(--brand); color: #FFF; border-radius: 4px; padding: 6px 14px; font-size: 12px; font-weight: 600; cursor: pointer; }
  @page { size: A4; margin: 14mm; }
  @media print {
    body { background: #FFF; padding: 0; }
    .toolbar { display: none; }
    .sheet { border: none; padding: 0; max-width: none; }
    .answer-appendix { break-before: page; page-break-before: always; }
  }
</style>`

func streamInlineImg(
	ctx context.Context,
	bw *errWriter,
	store AssetStore,
	key, mime, alt string,
	copyBuf []byte,
) {
	if bw.err != nil || key == "" {
		return
	}
	if store == nil {
		bw.err = fmt.Errorf("%w (%s): asset store unavailable", ErrAssetReadFailed, key)
		return
	}
	rc, expectedSize, err := store.OpenStream(ctx, key, MaxFigureBytes)
	if err != nil {
		bw.err = wrapAssetReadErr(key, err)
		return
	}
	bw.writeStr("<img src=\"data:" + html.EscapeString(mime) + ";base64,")
	if bw.err != nil {
		_ = rc.Close()
		return
	}
	enc := base64.NewEncoder(base64.StdEncoding, bw.w)
	n, copyErr := io.CopyBuffer(enc, io.LimitReader(rc, MaxFigureBytes+1), copyBuf)
	encCloseErr := enc.Close()
	rcCloseErr := rc.Close()
	if copyErr != nil {
		bw.err = wrapAssetReadErr(key, copyErr)
		return
	}
	if encCloseErr != nil {
		bw.err = encCloseErr
		return
	}
	if rcCloseErr != nil {
		bw.err = wrapAssetReadErr(key, rcCloseErr)
		return
	}
	if n > MaxFigureBytes {
		bw.err = storage.ErrByteBudget
		return
	}
	if expectedSize > 0 && n != expectedSize {
		bw.err = fmt.Errorf("%w (%s): truncated read %d/%d", ErrAssetReadFailed, key, n, expectedSize)
		return
	}
	bw.writeStr("\" alt=\"" + html.EscapeString(alt) + "\" />")
}
